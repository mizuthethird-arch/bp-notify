import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import type { Locale, NotificationChannel } from '../domain/events.js';

/** Parameters to insert a new notification log row. */
export interface NewNotificationRow {
  venueId: string;
  customerId: string | null;
  recipientHash: string;
  phoneLast3: string | null;
  channel: NotificationChannel;
  template: string;
  locale: Locale;
  status?: 'queued' | 'skipped';
  graceMinutes?: number;
  lastError?: string | null;
  variables?: Record<string, string> | null;
}

/** Queued notification row claimed by the retry worker. */
export interface DueNotificationRow {
  id: string;
  venueId: string;
  customerId: string | null;
  channel: NotificationChannel;
  template: string;
  locale: Locale;
  attempts: number;
  variables: Record<string, string> | null;
}

interface AttemptsRow extends RowDataPacket {
  attempts: number;
}

interface DueRow extends RowDataPacket {
  id: string;
  venue_id: string;
  customer_id: string | null;
  channel: NotificationChannel;
  template: string;
  locale: Locale;
  attempts: number;
  variables: string | Record<string, string> | null;
}

/** Grace period before the retry worker claims a newly queued row, letting post-commit delivery finish first. */
export const FIRST_SEND_GRACE_MINUTES = 2;

/** Inserts a notification row in the caller's transaction and returns its id. */
export async function insertNotification(tx: PoolConnection, row: NewNotificationRow): Promise<string> {
  const id = randomUUID();
  const status = row.status ?? 'queued';
  const variablesJson = row.variables ? JSON.stringify(row.variables) : null;
  const nextRetrySql =
    status !== 'queued'
      ? 'NULL'
      : row.graceMinutes && row.graceMinutes > 0
        ? `DATE_ADD(NOW(3), INTERVAL ${String(row.graceMinutes)} MINUTE)`
        : 'NOW(3)';
  await tx.query(
    `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, phone_last3, channel, template, locale, status, attempts, next_retry_at, last_error, variables)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ${nextRetrySql}, ?, ?)`,
    [
      id,
      row.venueId,
      row.customerId,
      row.recipientHash,
      row.phoneLast3,
      row.channel,
      row.template,
      row.locale,
      status,
      row.lastError ?? null,
      variablesJson,
    ],
  );
  return id;
}

/** Returns the current attempt count for a notification row. */
export async function getNotificationAttempts(db: PoolConnection | DbPool, id: string): Promise<number> {
  const [rows] = await db.query<AttemptsRow[]>('SELECT attempts FROM notifications WHERE id = ? LIMIT 1', [id]);
  return rows[0]?.attempts ?? 0;
}

/** Claims up to `limit` due queued notifications using FOR UPDATE SKIP LOCKED. */
export async function claimDueNotifications(tx: PoolConnection, limit = 20): Promise<DueNotificationRow[]> {
  const [rows] = await tx.query<DueRow[]>(
    `SELECT id, venue_id, customer_id, channel, template, locale, attempts, variables
     FROM notifications
     WHERE status = 'queued' AND next_retry_at <= NOW(3)
     ORDER BY next_retry_at ASC, created_at ASC, id ASC
     LIMIT ?
     FOR UPDATE SKIP LOCKED`,
    [limit],
  );
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  await tx.query('UPDATE notifications SET next_retry_at = DATE_ADD(NOW(), INTERVAL 5 MINUTE) WHERE id IN (?)', [ids]);
  return rows.map((r) => ({
    id: r.id,
    venueId: r.venue_id,
    customerId: r.customer_id,
    channel: r.channel,
    template: r.template,
    locale: r.locale,
    attempts: r.attempts,
    variables: r.variables as Record<string, string> | null,
  }));
}

/** Marks a notification row as sent with its provider message id. */
export async function markNotificationSent(
  db: PoolConnection | DbPool,
  id: string,
  providerId: string,
  attempts: number,
): Promise<void> {
  await db.query(
    `UPDATE notifications SET status = IF(status = 'delivered', 'delivered', 'sent'), provider_id = ?, attempts = ?, next_retry_at = NULL, last_error = NULL WHERE id = ?`,
    [providerId, attempts, id],
  );
}

/** Records a failed attempt and schedules the next retry timestamp. */
export async function scheduleNotificationRetry(
  db: PoolConnection | DbPool,
  id: string,
  attempts: number,
  nextRetryAt: Date,
  error: string,
): Promise<void> {
  await db.query(
    `UPDATE notifications SET status = 'queued', attempts = ?, next_retry_at = ?, last_error = ? WHERE id = ?`,
    [attempts, nextRetryAt, error.slice(0, 500), id],
  );
}

/** Marks a notification as permanently failed. */
export async function markNotificationFailed(
  tx: PoolConnection,
  id: string,
  attempts: number,
  error: string,
): Promise<void> {
  await tx.query(
    `UPDATE notifications SET status = 'failed', attempts = ?, next_retry_at = NULL, last_error = ? WHERE id = ?`,
    [attempts, error.slice(0, 500), id],
  );
}

/** Deletes all notification rows for a customer on GDPR erasure. */
export async function deleteNotificationsByCustomer(tx: PoolConnection, customerId: string): Promise<void> {
  await tx.query('DELETE FROM notifications WHERE customer_id = ?', [customerId]);
}

/** Skips a held notification that a push made unnecessary, or makes it due now. */
export async function settleNotification(db: DbPool, id: string, skip: boolean): Promise<void> {
  await db.query(
    skip
      ? "UPDATE notifications SET status = 'skipped', next_retry_at = NULL, last_error = 'push_sent' WHERE id = ? AND status = 'queued' AND attempts = 0"
      : "UPDATE notifications SET next_retry_at = NOW(3) WHERE id = ? AND status = 'queued' AND attempts = 0",
    [id],
  );
}

/** The final word of a provider about a message it accepted. */
export type Receipt = 'delivered' | 'failed';

/** Applies a receipt and answers whether it changed the notification. A delivered or failed one never moves back. */
export async function applyReceipt(tx: PoolConnection, id: string, receipt: Receipt): Promise<boolean> {
  const [result] = await tx.query<ResultSetHeader>(
    "UPDATE notifications SET status = ?, next_retry_at = NULL, last_error = ? WHERE id = ? AND status IN ('queued', 'sent')",
    [receipt, receipt === 'failed' ? 'not_delivered' : null, id],
  );
  return result.affectedRows === 1;
}

export async function findNotificationIdByProviderId(
  tx: PoolConnection,
  channel: NotificationChannel,
  providerId: string,
): Promise<string | null> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT id FROM notifications WHERE provider_id = ? AND channel = ? ORDER BY created_at DESC LIMIT 1',
    [providerId, channel],
  );
  return rows[0] ? String(rows[0]['id']) : null;
}

/** True for a notification of this channel created in the last day. */
export async function isRecentNotification(
  tx: PoolConnection,
  id: string,
  channel: NotificationChannel,
): Promise<boolean> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT 1 FROM notifications WHERE id = ? AND channel = ? AND created_at > DATE_SUB(NOW(3), INTERVAL 1 DAY)',
    [id, channel],
  );
  return rows.length > 0;
}

/** Queues an SMS in place of a WhatsApp "ready" message that did not arrive. Any other notification is left alone. */
export async function queueSmsInstead(tx: PoolConnection, id: string): Promise<boolean> {
  const [result] = await tx.query<ResultSetHeader>(
    `INSERT INTO notifications
       (id, venue_id, customer_id, recipient_hash, phone_last3, channel, template, locale, status, attempts, next_retry_at, variables)
     SELECT ?, venue_id, customer_id, recipient_hash, phone_last3, 'sms', template, locale, 'queued', 0, NOW(3), variables
       FROM notifications WHERE id = ? AND channel = 'whatsapp' AND template = 'order_ready'`,
    [randomUUID(), id],
  );
  return result.affectedRows === 1;
}
