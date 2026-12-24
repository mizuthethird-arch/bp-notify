import type { DbPool } from '@barpraza/service-kit';
import type { ResultSetHeader } from 'mysql2';

/** Deletes the entries of the delivery log older than the retention days. */
export async function forgetOldNotifications(
  pool: DbPool,
  retentionDays: number,
  now = new Date(),
): Promise<{ notifications: number }> {
  const [result] = await pool.query<ResultSetHeader>(
    'DELETE FROM notifications WHERE created_at < DATE_SUB(?, INTERVAL ? DAY)',
    [now, retentionDays],
  );
  return { notifications: result.affectedRows };
}
