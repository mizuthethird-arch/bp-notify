import { randomUUID } from 'node:crypto';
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

/** Marks a notification row as sent with its provider message id. */
export async function markNotificationSent(tx: PoolConnection, id: string, providerId: string, attempts: number): Promise<void> {
  await tx.query(
    `UPDATE notifications SET status = 'sent', provider_id = ?, attempts = ?, next_retry_at = NULL, last_error = NULL WHERE id = ?`,
    [providerId, attempts, id],
  );
}
