import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';

/** The messages, addresses, consents and devices of one customer. */
export async function readCustomerData(pool: DbPool, customerId: string): Promise<Record<string, RowDataPacket[]>> {
  const rows = async (sql: string) => (await pool.query<RowDataPacket[]>(sql, [customerId]))[0];
  return {
    messages: await rows(
      'SELECT channel, template, locale, status, created_at FROM notifications WHERE customer_id = ? ORDER BY created_at',
    ),
    order_contacts: await rows(
      'SELECT order_id, email, phone, locale, created_at FROM order_contacts WHERE customer_id = ? ORDER BY created_at',
    ),
    consents: await rows('SELECT kind, granted, updated_at FROM customer_consents WHERE customer_id = ? ORDER BY kind'),
    devices: await rows(
      "SELECT locale, created_at, expires_at FROM push_subscriptions WHERE kind = 'customer' AND scope = ? ORDER BY created_at",
    ),
  };
}
