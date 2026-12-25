import { consume, type Broker, type Consumer, type DbPool, type EventEnvelope } from '@barpraza/service-kit';
import type { Logger } from 'pino';
import { createNotifyService } from '../application/notify.service.js';
import type { AlertService } from '../application/alerts.service.js';
import type { OrderMessagesService } from '../application/order-messages.service.js';
import type { PushService } from '../application/push.service.js';
import { alertOf } from '../domain/alerts.js';
import { safeErrorMeta } from '../domain/error-meta.js';
import { findOrderTracking } from '../infrastructure/push.repository.js';
import type { MailSender } from '../ports/mail.js';

export const NOTIFY_QUEUE = 'notify.events';
export const NOTIFY_BINDINGS = [
  'order.*',
  'consent.changed',
  'customer.erasure_requested',
  'customer.export_ready',
  'feedback.received',
  'stock.low',
  'print.failed',
  'reservation.created',
  'audit.entry',
];

export interface NotifyConsumerOptions {
  broker: Broker;
  pool: DbPool;
  logger: Logger;
  mailSender: MailSender;
  venueId: string;
  recipientSalt?: string;
  pushService?: Pick<PushService, 'notifyReady' | 'forgetStaff'>;
  alertService?: Pick<AlertService, 'sound' | 'push'>;
  orderMessages?: OrderMessagesService;
}

/** The staff member who left, was turned off or changed role, or null for any other audit entry. */
function changedStaffId(event: EventEnvelope): string | null {
  if (event.type !== 'audit.entry') return null;
  const { action, entity_id: staffId, data } = event.data;
  const accessChanged = /role_id|is_active/.test(String(data['changedFields']));
  return action === 'staff.removed' || (action === 'staff.updated' && accessChanged) ? staffId : null;
}

/** Starts the RabbitMQ consumer on notify.events with inbox deduplication. */
export async function startNotifyConsumer(options: NotifyConsumerOptions): Promise<Consumer> {
  const service = createNotifyService({
    pool: options.pool,
    mailSender: options.mailSender,
    venueId: options.venueId,
    recipientSalt: options.recipientSalt ?? '',
  });

  function pushAfterCommit(push: () => Promise<unknown>): void {
    setImmediate(() => {
      void push().catch((error) => {
        options.logger.error(safeErrorMeta(error), 'notify push error');
      });
    });
  }

  return consume({
    broker: options.broker,
    pool: options.pool,
    queue: NOTIFY_QUEUE,
    bindings: NOTIFY_BINDINGS,
    handler: async (event, tx) => {
      const job = await service.prepareEvent(event, tx);
      const { pushService, alertService, orderMessages } = options;
      if (event.type === 'order.created') await orderMessages?.onCreated(tx, event);
      const staffId = changedStaffId(event);
      if (staffId) await pushService?.forgetStaff(staffId, tx);
      if (pushService && event.type === 'order.status_changed' && event.data.to === 'ready') {
        const orderId = event.data.order_id;
        if (!(await findOrderTracking(tx, orderId))) throw new Error('order.created has not arrived yet');
        const messageId = await orderMessages?.onReady(tx, orderId);
        pushAfterCommit(async () => {
          const { sent } = await pushService.notifyReady(orderId);
          if (messageId) await orderMessages?.afterPush(messageId, sent);
        });
      }
      const alert = alertOf(event);
      if (alert && alertService) {
        await alertService.sound(alert, tx);
        pushAfterCommit(() => alertService.push(alert));
      }
      if (job) {
        setImmediate(() => {
          void service.deliverAfterCommit(job).catch((error) => {
            options.logger.error(safeErrorMeta(error), 'notify post-commit delivery error');
          });
        });
      }
    },
    onError: (error) => {
      options.logger.error(safeErrorMeta(error), 'notify consumer error');
    },
  });
}
