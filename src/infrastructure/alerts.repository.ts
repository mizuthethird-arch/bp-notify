import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import {
  DEFAULT_ALERT_RULES,
  type AlertChannel,
  type AlertRule,
  type AlertRulesInput,
  type QuietHours,
} from '../domain/alerts.js';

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

const isDeadlock = (error: unknown): boolean => (error as { code?: string }).code === 'ER_LOCK_DEADLOCK';

/** Creates the default rules a venue does not have yet. Two workers may do it at once, so a deadlock starts it again. */
export async function ensureDefaultRules(db: DbPool, venueId: string): Promise<void> {
  const existing = new Set((await listRules(db, venueId)).map((rule) => `${rule.event} ${rule.channel}`));
  const missing = DEFAULT_ALERT_RULES.filter((rule) => !existing.has(`${rule.event} ${rule.channel}`));
  try {
    for (const rule of missing) {
      await db.query(
        `INSERT IGNORE INTO staff_alert_rules (id, venue_id, event, channel, threshold_min, roles, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [randomUUID(), venueId, rule.event, rule.channel, rule.threshold_min, JSON.stringify(rule.roles), rule.enabled],
      );
    }
  } catch (error) {
    if (!isDeadlock(error)) throw error;
    await ensureDefaultRules(db, venueId);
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

/** Changes the rules it names. Their roles stay. */
export async function updateRules(db: Db, venueId: string, rules: AlertRulesInput['rules']): Promise<void> {
  for (const rule of rules) {
    await db.query(
      'UPDATE staff_alert_rules SET threshold_min = ?, enabled = ? WHERE venue_id = ? AND event = ? AND channel = ?',
      [rule.threshold_min, rule.enabled, venueId, rule.event, rule.channel],
    );
  }
}

export async function findQuietHours(db: Db, venueId: string): Promise<QuietHours | null> {
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT from_time, to_time FROM alert_quiet_hours WHERE venue_id = ?',
    [venueId],
  );
  return rows[0] ? { from: String(rows[0]['from_time']), to: String(rows[0]['to_time']) } : null;
}

export async function saveQuietHours(db: Db, venueId: string, quiet: QuietHours | null): Promise<void> {
  if (!quiet) {
    await db.query('DELETE FROM alert_quiet_hours WHERE venue_id = ?', [venueId]);
    return;
  }
  await db.query(
    `INSERT INTO alert_quiet_hours (venue_id, from_time, to_time) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE from_time = VALUES(from_time), to_time = VALUES(to_time)`,
    [venueId, quiet.from, quiet.to],
  );
}

const LATE_COLUMN: Record<AlertChannel, string> = { sound: 'late_alerted_at', push: 'late_pushed_at' };

/** Orders of a venue that are still new, older than the cutoff and not alerted yet on this channel. */
export async function findLateOrders(
  db: Db,
  venueId: string,
  cutoff: Date,
  channel: AlertChannel,
): Promise<LateOrder[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT order_id, order_number, created_at FROM order_tracking
     WHERE venue_id = ? AND status = 'new' AND ${LATE_COLUMN[channel]} IS NULL AND created_at <= ?
     ORDER BY created_at LIMIT 50`,
    [venueId, cutoff],
  );
  return rows.map((row) => ({
    orderId: String(row['order_id']),
    orderNumber: Number(row['order_number']),
    createdAt: row['created_at'] as Date,
  }));
}

/** Marks an order as alerted on a channel if it is still new and not alerted. Returns false when another run or a status change got there first. */
export async function markLateAlerted(db: Db, orderId: string, at: Date, channel: AlertChannel): Promise<boolean> {
  const [result] = await db.query<ResultSetHeader>(
    `UPDATE order_tracking SET ${LATE_COLUMN[channel]} = ?
     WHERE order_id = ? AND status = 'new' AND ${LATE_COLUMN[channel]} IS NULL`,
    [at, orderId],
  );
  return result.affectedRows === 1;
}

/** Keeps the status an order reached, so a late alert is never raised for an order that moved on. */
export async function setOrderStatus(db: Db, orderId: string, status: string): Promise<void> {
  await db.query('UPDATE order_tracking SET status = ? WHERE order_id = ?', [status, orderId]);
}
