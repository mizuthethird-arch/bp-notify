import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { DEFAULT_ALERT_RULES, type AlertRule } from '../domain/alerts.js';

type Db = PoolConnection | DbPool;

interface RuleRow extends RowDataPacket {
  id: string;
  event: AlertRule['event'];
  channel: AlertRule['channel'];
  threshold_min: number;
  roles: string[];
  enabled: number;
}

export interface LateOrder {
  orderId: string;
  orderNumber: number;
  createdAt: Date;
}

const toRule = (row: RuleRow): AlertRule => ({
  id: row.id,
  event: row.event,
  channel: row.channel,
  threshold_min: row.threshold_min,
  roles: row.roles,
  enabled: row.enabled === 1,
});

/** Creates the default rules of a venue that has none yet. Rules it already has are left as they are. */
export async function ensureDefaultRules(db: Db, venueId: string): Promise<void> {
  for (const rule of DEFAULT_ALERT_RULES) {
    await db.query(
      `INSERT IGNORE INTO staff_alert_rules (id, venue_id, event, channel, threshold_min, roles, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [randomUUID(), venueId, rule.event, rule.channel, rule.threshold_min, JSON.stringify(rule.roles), rule.enabled],
    );
  }
}

/** The alert rules of a venue. */
export async function listRules(db: Db, venueId: string): Promise<AlertRule[]> {
  const [rows] = await db.query<RuleRow[]>(
    'SELECT id, event, channel, threshold_min, roles, enabled FROM staff_alert_rules WHERE venue_id = ? ORDER BY event, channel',
    [venueId],
  );
  return rows.map(toRule);
}

/** Orders of a venue that are still new, older than the cutoff and not alerted yet. */
export async function findLateOrders(db: Db, venueId: string, cutoff: Date): Promise<LateOrder[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT order_id, order_number, created_at FROM order_tracking
     WHERE venue_id = ? AND status = 'new' AND late_alerted_at IS NULL AND created_at <= ?
     ORDER BY created_at LIMIT 50`,
    [venueId, cutoff],
  );
  return rows.map((row) => ({
    orderId: String(row['order_id']),
    orderNumber: Number(row['order_number']),
    createdAt: row['created_at'] as Date,
  }));
}

/** Marks an order as alerted if it is still new and not alerted. Returns false when another run or a status change got there first. */
export async function markLateAlerted(tx: PoolConnection, orderId: string, at: Date): Promise<boolean> {
  const [result] = await tx.query<import('mysql2').ResultSetHeader>(
    "UPDATE order_tracking SET late_alerted_at = ? WHERE order_id = ? AND status = 'new' AND late_alerted_at IS NULL",
    [at, orderId],
  );
  return result.affectedRows === 1;
}

/** Keeps the status an order reached, so a late alert is never raised for an order that moved on. */
export async function setOrderStatus(db: Db, orderId: string, status: string): Promise<void> {
  await db.query('UPDATE order_tracking SET status = ? WHERE order_id = ?', [status, orderId]);
}
