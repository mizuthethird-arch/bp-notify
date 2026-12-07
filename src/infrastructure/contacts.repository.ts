import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import type { Locale, StoredOrderContact } from '../domain/events.js';

interface ContactRow extends RowDataPacket {
  order_id: string;
  venue_id: string;
  email: string;
  customer_id: string | null;
  locale: Locale;
}

/** Upserts a customer contact for an order inside the caller's transaction. */
export async function saveOrderContact(tx: PoolConnection, contact: StoredOrderContact): Promise<void> {
  await tx.query(
    `INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE email = VALUES(email), customer_id = VALUES(customer_id), locale = VALUES(locale)`,
    [contact.orderId, contact.venueId, contact.email, contact.customerId, contact.locale],
  );
}

/** Looks up the stored contact for an order, or null if none exists. */
export async function findOrderContact(
  db: PoolConnection | DbPool,
  orderId: string,
): Promise<StoredOrderContact | null> {
  const [rows] = await db.query<ContactRow[]>(
    'SELECT order_id, venue_id, email, customer_id, locale FROM order_contacts WHERE order_id = ? LIMIT 1',
    [orderId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    orderId: row.order_id,
    venueId: row.venue_id,
    email: row.email,
    customerId: row.customer_id,
    locale: row.locale,
  };
}

/** Deletes all order contacts belonging to a customer on GDPR erasure. */
export async function deleteOrderContactsByCustomer(tx: PoolConnection, customerId: string): Promise<void> {
  await tx.query('DELETE FROM order_contacts WHERE customer_id = ?', [customerId]);
}

/** Purges order contacts older than the configured retention period in days. */
export async function purgeOldOrderContacts(db: PoolConnection | DbPool, retentionDays: number): Promise<void> {
  await db.query('DELETE FROM order_contacts WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY)', [retentionDays]);
}
