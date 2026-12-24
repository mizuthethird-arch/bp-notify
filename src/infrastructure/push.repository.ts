import { createHash, randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import type { Locale } from '../domain/events.js';
import type { PushTarget } from '../ports/push.js';

type Db = PoolConnection | DbPool;

export interface OrderTracking {
  orderId: string;
  venueId: string;
  orderNumber: number;
  customerId: string | null;
  trackingTokenHash: string | null;
  pickupAt: Date;
}

export interface NewSubscription {
  venueId: string;
  kind: 'guest' | 'customer' | 'staff';
  scope: string;
  locale: Locale;
  target: PushTarget;
  expiresAt: Date | null;
  /** The staff member and role behind a staff device. */
  staff: { staffId: string; role: string } | null;
}

export interface ReadySubscription extends PushTarget {
  id: string;
  locale: Locale;
}

interface TrackingRow extends RowDataPacket {
  order_id: string;
  venue_id: string;
  order_number: number;
  customer_id: string | null;
  tracking_token_hash: string | null;
  pickup_at: Date;
}

const toTracking = (row: TrackingRow): OrderTracking => ({
  orderId: row.order_id,
  venueId: row.venue_id,
  orderNumber: row.order_number,
  customerId: row.customer_id,
  trackingTokenHash: row.tracking_token_hash,
  pickupAt: row.pickup_at,
});

const toReadySubscription = (row: RowDataPacket): ReadySubscription => ({
  id: row['id'] as string,
  endpoint: row['endpoint'] as string,
  p256dh: row['p256dh'] as string,
  auth: row['auth'] as string,
  locale: row['locale'] as Locale,
});

/** Keeps what a push needs to know about an order: its number, owner, pickup time and the hash of its tracking token. */
export async function saveOrderTracking(db: Db, tracking: OrderTracking): Promise<void> {
  await db.query(
    `INSERT INTO order_tracking (order_id, venue_id, order_number, customer_id, tracking_token_hash, pickup_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE order_number = VALUES(order_number), customer_id = VALUES(customer_id),
       tracking_token_hash = VALUES(tracking_token_hash), pickup_at = VALUES(pickup_at)`,
    [
      tracking.orderId,
      tracking.venueId,
      tracking.orderNumber,
      tracking.customerId,
      tracking.trackingTokenHash,
      tracking.pickupAt,
    ],
  );
}

/** The stored tracking data of an order, or null when notify never saw it. */
export async function findOrderTracking(db: Db, orderId: string): Promise<OrderTracking | null> {
  const [rows] = await db.query<TrackingRow[]>('SELECT * FROM order_tracking WHERE order_id = ? LIMIT 1', [orderId]);
  return rows[0] ? toTracking(rows[0]) : null;
}

/** Saves a device, or refreshes its keys, language and expiry when the same device subscribes again. Returns its id. */
export async function saveSubscription(db: Db, input: NewSubscription): Promise<string> {
  const endpointHash = createHash('sha256').update(input.target.endpoint).digest('hex');
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT id FROM push_subscriptions WHERE endpoint_hash = ? AND kind = ? AND scope = ? LIMIT 1',
    [endpointHash, input.kind, input.scope],
  );
  const existing = rows[0]?.['id'] as string | undefined;
  if (existing) {
    await db.query(
      'UPDATE push_subscriptions SET p256dh = ?, auth = ?, locale = ?, expires_at = ?, staff_id = ?, staff_role = ? WHERE id = ?',
      [
        input.target.p256dh,
        input.target.auth,
        input.locale,
        input.expiresAt,
        input.staff?.staffId ?? null,
        input.staff?.role ?? null,
        existing,
      ],
    );
    return existing;
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO push_subscriptions
       (id, venue_id, kind, scope, locale, endpoint, endpoint_hash, p256dh, auth, expires_at, staff_id, staff_role)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.venueId,
      input.kind,
      input.scope,
      input.locale,
      input.target.endpoint,
      endpointHash,
      input.target.p256dh,
      input.target.auth,
      input.expiresAt,
      input.staff?.staffId ?? null,
      input.staff?.role ?? null,
    ],
  );
  return id;
}

/** Deletes one subscription. False when it did not exist. */
export async function deleteSubscription(db: Db, id: string): Promise<boolean> {
  const [result] = await db.query<ResultSetHeader>('DELETE FROM push_subscriptions WHERE id = ?', [id]);
  return result.affectedRows > 0;
}

/** The devices to tell that an order is ready: its guest subscription and the customer's devices that have not expired. */
export async function findReadySubscriptions(
  db: Db,
  orderId: string,
  customerId: string | null,
  now: Date,
): Promise<ReadySubscription[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, endpoint, p256dh, auth, locale FROM push_subscriptions
     WHERE ((kind = 'guest' AND scope = ?) OR (kind = 'customer' AND scope = ?))
       AND (expires_at IS NULL OR expires_at > ?)
     ORDER BY kind, created_at, id`,
    [orderId, customerId ?? '', now],
  );
  return rows.map(toReadySubscription);
}

/** The devices of a customer. */
export async function findCustomerSubscriptions(db: Db, customerId: string): Promise<ReadySubscription[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT id, endpoint, p256dh, auth, locale FROM push_subscriptions WHERE kind = 'customer' AND scope = ? ORDER BY created_at, id",
    [customerId],
  );
  return rows.map(toReadySubscription);
}

/** The devices of the staff of a venue with one of these roles. */
export async function findStaffSubscriptions(
  db: Db,
  venueId: string,
  roles: readonly string[],
): Promise<ReadySubscription[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, endpoint, p256dh, auth, locale FROM push_subscriptions
     WHERE venue_id = ? AND kind = 'staff' AND staff_role IN (?) ORDER BY created_at, id`,
    [venueId, roles],
  );
  return rows.map(toReadySubscription);
}

/** Deletes every device of a staff member. */
export async function deleteStaffSubscriptions(db: Db, staffId: string): Promise<void> {
  await db.query('DELETE FROM push_subscriptions WHERE staff_id = ?', [staffId]);
}

/** Deletes the subscriptions with these ids. */
export async function deleteSubscriptions(db: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('DELETE FROM push_subscriptions WHERE id IN (?)', [ids]);
}

/** Deletes expired subscriptions and tracking rows older than the retention period. */
export async function purgePush(db: Db, now: Date, retentionDays: number): Promise<void> {
  await db.query('DELETE FROM push_subscriptions WHERE expires_at IS NOT NULL AND expires_at < ?', [now]);
  await db.query('DELETE FROM order_tracking WHERE created_at < DATE_SUB(?, INTERVAL ? DAY)', [now, retentionDays]);
}

/** Erases the push data of a customer: their devices, the guest devices of their orders, and the tracking rows. */
export async function deletePushByCustomer(db: Db, customerId: string): Promise<void> {
  await db.query(
    `DELETE FROM push_subscriptions WHERE (kind = 'customer' AND scope = ?)
       OR (kind = 'guest' AND scope IN (SELECT order_id FROM order_tracking WHERE customer_id = ?))`,
    [customerId, customerId],
  );
  await db.query('DELETE FROM order_tracking WHERE customer_id = ?', [customerId]);
}
