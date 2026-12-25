import { createOutbox, withTransaction, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import {
  DEFAULT_ALERT_RULES,
  isQuiet,
  type AlertChannel,
  type AlertEvent,
  type AlertRule,
  type AlertRulesInput,
  type QuietHours,
  type StaffAlert,
} from '../domain/alerts.js';
import {
  ensureDefaultRules,
  findLateOrders,
  findQuietHours,
  listRules,
  markLateAlerted,
  saveQuietHours,
  updateRules,
  type LateOrder,
} from '../infrastructure/alerts.repository.js';
import type { PushService } from './push.service.js';

export interface AlertServiceDeps {
  pool: DbPool;
  venueId: string;
  push: Pick<PushService, 'notifyStaff'>;
  now?: () => Date;
}

export interface AlertSettings {
  rules: AlertRule[];
  quiet_hours: QuietHours | null;
}

const MINUTE_MS = 60_000;

/** The alert rules of the venue, and the alerts they allow: a sound on the consoles or a push to the phones of staff. */
export function createAlertService(deps: AlertServiceDeps) {
  const { pool, venueId } = deps;
  const outbox = createOutbox({ producer: 'notify', venueId });
  const now = deps.now ?? (() => new Date());

  async function settings(): Promise<AlertSettings> {
    await ensureDefaultRules(pool, venueId);
    return { rules: await listRules(pool, venueId), quiet_hours: await findQuietHours(pool, venueId) };
  }

  async function activeRule(event: AlertEvent, channel: AlertChannel): Promise<AlertRule | undefined> {
    const { rules } = await settings();
    return rules.find((rule) => rule.event === event && rule.channel === channel && rule.enabled);
  }

  /** Pushes an alert to the staff its rule names, unless the rule is off or the venue is in its quiet hours. */
  async function push(alert: StaffAlert): Promise<void> {
    const rule = await activeRule(alert.event, 'push');
    if (!rule || isQuiet(await findQuietHours(pool, venueId), now())) return;
    await deps.push.notifyStaff(rule.roles, alert);
  }

  const minutesLate = (order: LateOrder, at: Date): number =>
    Math.floor((at.getTime() - order.createdAt.getTime()) / MINUTE_MS);

  async function soundLate(order: LateOrder, roles: string[], at: Date): Promise<boolean> {
    return withTransaction(pool, async (tx) => {
      if (!(await markLateAlerted(tx, order.orderId, at, 'sound'))) return false;
      await outbox.enqueue(tx, 'alert.raised', {
        kind: 'late_order',
        roles,
        order_id: order.orderId,
        number: order.orderNumber,
        minutes: minutesLate(order, at),
      });
      return true;
    });
  }

  async function pushLate(order: LateOrder, at: Date): Promise<boolean> {
    if (!(await markLateAlerted(pool, order.orderId, at, 'push'))) return false;
    await push({
      event: 'order.late',
      orderId: order.orderId,
      number: order.orderNumber,
      minutes: minutesLate(order, at),
    });
    return true;
  }

  return {
    settings,
    push,

    /** Changes the rules it names and the quiet hours, all or nothing. */
    async save(input: AlertRulesInput): Promise<AlertSettings> {
      await ensureDefaultRules(pool, venueId);
      await withTransaction(pool, async (tx) => {
        await updateRules(tx, venueId, input.rules);
        await saveQuietHours(tx, venueId, input.quiet_hours);
      });
      return settings();
    },

    /** Raises the alert the consoles sound for, inside the transaction of its event. New orders sound by themselves. */
    async sound(alert: StaffAlert, tx: PoolConnection): Promise<void> {
      const isSoundRule = (rule: Pick<AlertRule, 'event' | 'channel'>) =>
        rule.event === alert.event && rule.channel === 'sound';
      const rule = (await listRules(tx, venueId)).find(isSoundRule) ?? DEFAULT_ALERT_RULES.find(isSoundRule);
      if (!rule?.enabled) return;
      const { roles } = rule;
      if (alert.event === 'stock.low') {
        await outbox.enqueue(tx, 'alert.raised', { kind: 'low_stock', roles, stock_item_id: alert.stockItemId });
      }
      if (alert.event === 'print.failed') await outbox.enqueue(tx, 'alert.raised', { kind: 'print_failed', roles });
      if (alert.event === 'customer.erasure_requested') {
        await outbox.enqueue(tx, 'alert.raised', { kind: 'data_request', roles });
      }
    },

    /** Alerts once per channel for each order that stays new longer than the late rule of that channel. */
    async raiseLateOrders(): Promise<number> {
      const at = now();
      let raised = 0;
      for (const channel of ['sound', 'push'] as const) {
        const rule = await activeRule('order.late', channel);
        if (!rule) continue;
        const cutoff = new Date(at.getTime() - rule.threshold_min * MINUTE_MS);
        for (const order of await findLateOrders(pool, venueId, cutoff, channel)) {
          const done = channel === 'sound' ? await soundLate(order, rule.roles, at) : await pushLate(order, at);
          if (done) raised += 1;
        }
      }
      return raised;
    },
  };
}

export type AlertService = ReturnType<typeof createAlertService>;
