import { createOutbox, withTransaction, type DbPool } from '@barpraza/service-kit';
import { renderTemplate } from '../domain/templates.js';
import { findOrderContact, purgeOldOrderContacts } from '../infrastructure/contacts.repository.js';
import {
  claimDueNotifications,
  markNotificationFailed,
  type DueNotificationRow,
} from '../infrastructure/notifications.repository.js';
import { findTemplate } from '../infrastructure/templates.repository.js';
import type { DeliveryInput, createNotifyService } from './notify.service.js';
import type { AlertService } from './alerts.service.js';
import type { PushService } from './push.service.js';

export interface RetryWorkerOptions {
  pool: DbPool;
  notifyService: ReturnType<typeof createNotifyService>;
  pollMs: number;
  contactRetentionDays: number;
  pushService?: Pick<PushService, 'purge'>;
  alertService?: Pick<AlertService, 'raiseLateOrders'>;
  venueId?: string;
  onError: (error: unknown) => void;
}

/** Polls queued notifications whose retry time is due, raises late order alerts and purges expired order contacts and push data. */
export function createRetryWorker(options: RetryWorkerOptions) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;

  async function failRow(row: DueNotificationRow, reason: string): Promise<null> {
    await withTransaction(options.pool, async (tx) => {
      const outbox = createOutbox({ producer: 'notify', venueId: options.venueId ?? row.venueId });
      await markNotificationFailed(tx, row.id, row.attempts + 1, reason);
      await outbox.enqueue(tx, 'notification.failed', {
        notification_id: row.id,
        channel: row.channel,
        error: reason,
      });
    });
    return null;
  }

  async function buildJob(row: DueNotificationRow): Promise<DeliveryInput | null> {
    const template = await findTemplate(options.pool, row.template, row.channel, row.locale);
    if (!template) return failRow(row, 'template_missing');

    const vars = row.variables;
    if (!vars?.orderId) return failRow(row, 'not_retryable');

    const contact = await findOrderContact(options.pool, vars.orderId);
    const to = row.channel === 'email' ? contact?.email : contact?.phone;
    if (!to) return failRow(row, 'contact_missing');

    const rendered = renderTemplate(template, vars);
    return {
      id: row.id,
      venueId: row.venueId,
      channel: row.channel,
      recipient: to,
      retryable: true,
      message: {
        to,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      },
    };
  }

  async function runTick(): Promise<void> {
    await purgeOldOrderContacts(options.pool, options.contactRetentionDays);
    await options.pushService?.purge(options.contactRetentionDays);
    await options.alertService?.raiseLateOrders();
    const dueRows = await withTransaction(options.pool, (tx) => claimDueNotifications(tx, 20));
    for (const row of dueRows) {
      const job = await buildJob(row);
      if (job) {
        await options.notifyService.deliverAfterCommit(job);
      }
    }
  }

  return {
    runTick,

    start(): void {
      if (timer) return;
      timer = setInterval(() => {
        if (running) return;
        running = true;
        void runTick()
          .catch(options.onError)
          .finally(() => {
            running = false;
          });
      }, options.pollMs);
    },

    async stop(): Promise<void> {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
