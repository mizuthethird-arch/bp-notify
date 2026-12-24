import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';

/** Keeps the number of an order, as order.created does. */
export async function trackOrder(db: DbPool | PoolConnection, orderId: string, number = 45): Promise<void> {
  await db.query(
    "REPLACE INTO order_tracking (order_id, venue_id, order_number, pickup_at) VALUES (?, 'venue-1', ?, NOW(3))",
    [orderId, number],
  );
}
