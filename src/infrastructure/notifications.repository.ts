import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2';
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
}

interface AttemptsRow extends RowDataPacket {
  attempts: number;
}

/** Inserts a queued notification row in the caller's transaction and returns its id. */
export async function insertNotification(tx: PoolConnection, row: NewNotificationRow): Promise<string> {
  const id = randomUUID();
  await tx.query(
    `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, phone_last3, channel, template, locale, status, attempts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0)`,
    [id, row.venueId, row.customerId, row.recipientHash, row.phoneLast3, row.channel, row.template, row.locale],
  );
  return id;
}

/** Returns the current attempt count for a notification row. */
export async function getNotificationAttempts(db: PoolConnection | DbPool, id: string): Promise<number> {
  const [rows] = await db.query<AttemptsRow[]>('SELECT attempts FROM notifications WHERE id = ? LIMIT 1', [id]);
  return rows[0]?.attempts ?? 0;
}

/** Marks a notification row as sent with its provider message id. */
export async function markNotificationSent(
  db: PoolConnection | DbPool,
  id: string,
  providerId: string,
  attempts: number,
): Promise<void> {
  await db.query(
    `UPDATE notifications SET status = 'sent', provider_id = ?, attempts = ?, next_retry_at = NULL, last_error = NULL WHERE id = ?`,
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
