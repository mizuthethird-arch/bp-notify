import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

/** A customer who writes on WhatsApp accepts messages about their orders there. */
export async function saveOptIn(tx: PoolConnection, phoneHash: string): Promise<void> {
  await tx.query('INSERT IGNORE INTO whatsapp_opt_ins (phone_hash) VALUES (?)', [phoneHash]);
}

export async function deleteOptIn(tx: PoolConnection, phoneHash: string): Promise<void> {
  await tx.query('DELETE FROM whatsapp_opt_ins WHERE phone_hash = ?', [phoneHash]);
}

export async function isOptedIn(tx: PoolConnection, phoneHash: string): Promise<boolean> {
  const [rows] = await tx.query<RowDataPacket[]>('SELECT 1 FROM whatsapp_opt_ins WHERE phone_hash = ?', [phoneHash]);
  return rows.length > 0;
}
