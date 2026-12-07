import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

interface ConsentRow extends RowDataPacket {
  granted: number;
}

/** Upserts a customer's consent state for a given consent kind. */
export async function upsertConsent(
  tx: PoolConnection,
  customerId: string,
  kind: string,
  granted: boolean,
): Promise<void> {
  await tx.query(
    `INSERT INTO customer_consents (customer_id, kind, granted)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE granted = VALUES(granted)`,
    [customerId, kind, granted ? 1 : 0],
  );
}

/** Returns true only when the customer has explicitly granted marketing consent. */
export async function hasMarketingConsent(db: PoolConnection | DbPool, customerId: string): Promise<boolean> {
  const [rows] = await db.query<ConsentRow[]>(
    "SELECT granted FROM customer_consents WHERE customer_id = ? AND kind = 'marketing' LIMIT 1",
    [customerId],
  );
  return rows[0]?.granted === 1;
}

/** Deletes all consent rows for a customer on erasure. */
export async function deleteConsentsByCustomer(tx: PoolConnection, customerId: string): Promise<void> {
  await tx.query('DELETE FROM customer_consents WHERE customer_id = ?', [customerId]);
}
