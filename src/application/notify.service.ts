import { createOutbox, type DbPool, type EventEnvelope } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import { eventToNotificationIntent, type NotificationChannel } from '../domain/events.js';
import { DEFAULT_RETRY_DELAYS_MS, nextRetryDecision } from '../domain/retry.js';
import { renderTemplate } from '../domain/templates.js';
import {
  getNotificationAttempts,
  insertNotification,
  markNotificationFailed,
  markNotificationSent,
  scheduleNotificationRetry,
} from '../infrastructure/notifications.repository.js';
import { findTemplate } from '../infrastructure/templates.repository.js';
import type { MailMessage, MailSender } from '../ports/mail.js';

export interface NotifyServiceDeps {
  pool: DbPool;
  mailSender: MailSender;
  venueId: string;
  recipientSalt?: string;
  retryDelaysMs?: readonly number[];
  now?: () => Date;
}

export interface DeliveryInput {
  id: string;
  venueId: string;
  channel: NotificationChannel;
  recipient: string;
  message: MailMessage;
}

/** Coordinates event handling, template rendering, sending, and retry/outbox failure logging. */
export function createNotifyService(deps: NotifyServiceDeps) {
  const outbox = createOutbox({ producer: 'notify', venueId: deps.venueId });
  const delaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const nowFn = deps.now ?? (() => new Date());

  async function attemptInTx(tx: PoolConnection, input: DeliveryInput): Promise<'sent' | 'retry' | 'failed'> {
    const attempt = (await getNotificationAttempts(tx, input.id)) + 1;
    try {
      const result = await deps.mailSender.send(input.message);
      await markNotificationSent(tx, input.id, result.providerId, attempt);
      return 'sent';
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const decision = nextRetryDecision(attempt, nowFn(), delaysMs);
      if (!decision.exhausted) {
        await scheduleNotificationRetry(tx, input.id, attempt, decision.nextRetryAt, errorMessage);
        return 'retry';
      }
      await markNotificationFailed(tx, input.id, attempt, errorMessage);
      await outbox.enqueue(tx, 'notification.failed', {
        notification_id: input.id,
        channel: input.channel,
        error: errorMessage.slice(0, 500),
      });
      return 'failed';
    }
  }

  return {
    async handleEvent(event: EventEnvelope, tx: PoolConnection): Promise<void> {
      const intent = eventToNotificationIntent(event, deps.recipientSalt ?? '');
      if (!intent) return;

      const id = await insertNotification(tx, {
        venueId: intent.venueId,
        customerId: intent.customerId,
        recipientHash: intent.recipientHash,
        phoneLast3: intent.phoneLast3,
        channel: intent.channel,
        template: intent.template,
        locale: intent.locale,
      });

      const template = await findTemplate(tx, intent.template, intent.channel, intent.locale);
      if (!template) return;

      const rendered = renderTemplate(template, intent.variables);
      await attemptInTx(tx, {
        id,
        venueId: intent.venueId,
        channel: intent.channel,
        recipient: intent.recipient,
        message: {
          to: intent.recipient,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        },
      });
    },

    async retryDelivery(input: DeliveryInput): Promise<'sent' | 'retry' | 'failed'> {
      const conn = await deps.pool.getConnection();
      try {
        await conn.beginTransaction();
        const outcome = await attemptInTx(conn, input);
        await conn.commit();
        return outcome;
      } catch (error) {
        await conn.rollback().catch(() => undefined);
        throw error;
      } finally {
        conn.release();
      }
    },
  };
}
