import { createOutbox, withTransaction, type DbPool } from '@barpraza/service-kit';
import type { AlertRule } from '../domain/alerts.js';
import { ensureDefaultRules, findLateOrders, listRules, markLateAlerted } from '../infrastructure/alerts.repository.js';

export interface AlertServiceDeps {
  pool: DbPool;
  venueId: string;
  now?: () => Date;
}

const MINUTE_MS = 60_000;

/** Reads the alert rules of the venue and raises one alert.raised for each order that stays new past the late rule. */
export function createAlertService(deps: AlertServiceDeps) {
  const outbox = createOutbox({ producer: 'notify', venueId: deps.venueId });
  const now = deps.now ?? (() => new Date());

  async function rules(): Promise<AlertRule[]> {
    await ensureDefaultRules(deps.pool, deps.venueId);
    return listRules(deps.pool, deps.venueId);
  }

  return {
    listRules: rules,

    async raiseLateOrders(): Promise<number> {
      const rule = (await rules()).find((candidate) => candidate.event === 'order.late' && candidate.enabled);
      if (!rule) return 0;
      const at = now();
      const cutoff = new Date(at.getTime() - rule.threshold_min * MINUTE_MS);
      let raised = 0;
      for (const order of await findLateOrders(deps.pool, deps.venueId, cutoff)) {
        const done = await withTransaction(deps.pool, async (tx) => {
          if (!(await markLateAlerted(tx, order.orderId, at))) return false;
          await outbox.enqueue(tx, 'alert.raised', {
            kind: 'late_order',
            roles: rule.roles,
            order_id: order.orderId,
            number: order.orderNumber,
            minutes: Math.floor((at.getTime() - order.createdAt.getTime()) / MINUTE_MS),
          });
          return true;
        });
        if (done) raised += 1;
      }
      return raised;
    },
  };
}
