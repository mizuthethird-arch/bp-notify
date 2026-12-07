import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { Logger } from 'pino';
import { createNotifyService } from '../application/notify.service.js';
import type { MailSender } from '../ports/mail.js';

export const NOTIFY_QUEUE = 'notify.events';
export const NOTIFY_BINDINGS = ['order.*', 'consent.changed', 'customer.erasure_requested', 'customer.export_ready'];

export interface NotifyConsumerOptions {
  broker: Broker;
  pool: DbPool;
  logger: Logger;
  mailSender: MailSender;
  venueId: string;
  recipientSalt?: string;
}

function safeErrorMeta(error: unknown): { errorName: string; errorCode?: string } {
  if (!(error instanceof Error)) return { errorName: 'UnknownError' };
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? { errorName: error.name, errorCode: code } : { errorName: error.name };
}

/** Starts the RabbitMQ consumer on notify.events with inbox deduplication. */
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
      const job = await service.prepareEvent(event, tx);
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
