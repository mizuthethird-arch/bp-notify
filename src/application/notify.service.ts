import { createOutbox, type DbPool, type EventEnvelope } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import {
  eventToNotificationIntent,
  extractPhoneLast3,
  hashRecipient,
  isConsentGranted,
  type Locale,
  type NotificationChannel,
  type NotificationIntent,
} from '../domain/events.js';
import { DEFAULT_RETRY_DELAYS_MS, nextRetryDecision } from '../domain/retry.js';
import { renderTemplate } from '../domain/templates.js';
import {
  deleteConsentsByCustomer,
  hasMarketingConsent,
  upsertConsent,
} from '../infrastructure/consents.repository.js';
import {
  deleteNotificationsByCustomer,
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

export interface MarketingInput {
  venueId: string;
  customerId: string;
  recipient: string;
  channel: NotificationChannel;
  template: string;
  locale: Locale;
  variables: Record<string, string>;
}

/** Coordinates event handling, template rendering, consent/erasure, sending, and retry/outbox logging. */
export function createNotifyService(deps: NotifyServiceDeps) {
  const outbox = createOutbox({ producer: 'notify', venueId: deps.venueId });
  const delaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const nowFn = deps.now ?? (() => new Date());
  const salt = deps.recipientSalt ?? '';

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

  async function dispatchIntent(tx: PoolConnection, intent: NotificationIntent): Promise<string | null> {
    if (intent.isMarketing && intent.customerId) {
      const allowed = await hasMarketingConsent(tx, intent.customerId);
      if (!allowed) return null;
    }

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
    if (!template) return id;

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
    return id;
  }

  return {
    async handleEvent(event: EventEnvelope, tx: PoolConnection): Promise<void> {
      if (event.type === 'consent.changed') {
        if (event.data.customer_id) {
          await upsertConsent(tx, event.data.customer_id, event.data.kind, isConsentGranted(event.data.granted));
        }
        return;
      }

      if (event.type === 'customer.erasure_requested') {
        if (event.data.customer_id) {
          await deleteNotificationsByCustomer(tx, event.data.customer_id);
          await deleteConsentsByCustomer(tx, event.data.customer_id);
        }
        return;
      }

      const intent = eventToNotificationIntent(event, salt);
      if (!intent) return;
      await dispatchIntent(tx, intent);
    },

    async sendMarketingNotification(tx: PoolConnection, input: MarketingInput): Promise<string | null> {
      return dispatchIntent(tx, {
        venueId: input.venueId,
        customerId: input.customerId,
        recipient: input.recipient,
        recipientHash: hashRecipient(input.recipient, salt),
        phoneLast3: extractPhoneLast3(input.channel, input.recipient),
        channel: input.channel,
        template: input.template,
        locale: input.locale,
        isMarketing: true,
        variables: input.variables,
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
