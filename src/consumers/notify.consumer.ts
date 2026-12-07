import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { Logger } from 'pino';
import { createNotifyService } from '../application/notify.service.js';
import type { MailSender } from '../ports/mail.js';

export const NOTIFY_QUEUE = 'notify.events';
export const NOTIFY_BINDINGS = ['order.*', 'staff.invited', 'consent.changed', 'customer.erasure_requested'];

export interface NotifyConsumerOptions {
  broker: Broker;
  pool: DbPool;
  logger: Logger;
  mailSender: MailSender;
  venueId: string;
  recipientSalt?: string;
}

/** Starts the RabbitMQ consumer on notify.q with inbox deduplication. */
export async function startNotifyConsumer(options: NotifyConsumerOptions): Promise<Consumer> {
  const service = createNotifyService({
    pool: options.pool,
    mailSender: options.mailSender,
    venueId: options.venueId,
    recipientSalt: options.recipientSalt ?? '',
  });

  return consume({
    broker: options.broker,
    pool: options.pool,
    queue: NOTIFY_QUEUE,
    bindings: NOTIFY_BINDINGS,
    handler: async (event, tx) => {
      await service.handleEvent(event, tx);
    },
    onError: (error) => {
      options.logger.error({ err: error }, 'notify consumer error');
    },
  });
}
