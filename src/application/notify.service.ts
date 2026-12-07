import { createOutbox, withTransaction, type DbPool, type EventEnvelope } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import {
  eventToNotificationIntent,
  extractOrderContact,
  extractPhoneLast3,
  hashRecipient,
  isConsentGranted,
  type Locale,
  type NotificationChannel,
  type NotificationIntent,
} from '../domain/events.js';
import { DEFAULT_RETRY_DELAYS_MS, nextRetryDecision } from '../domain/retry.js';
import { renderTemplate } from '../domain/templates.js';
import { deleteConsentsByCustomer, hasMarketingConsent, upsertConsent } from '../infrastructure/consents.repository.js';
import {
  deleteOrderContactsByCustomer,
  findOrderContact,
  saveOrderContact,
} from '../infrastructure/contacts.repository.js';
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
  retryable: boolean;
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

/**
 * Coordinates event handling, template rendering, consent/erasure, sending, and retry/outbox logging.
 *
 * Mail delivery runs outside the inbox DB transaction (prepareEvent commits the queued row first, then
 * deliverAfterCommit sends the mail and records status in a short second transaction). A crash between
 * commit and send leaves a queued row that the retry worker picks up; templates must be safe to repeat.
 */
export function createNotifyService(deps: NotifyServiceDeps) {
  const outbox = createOutbox({ producer: 'notify', venueId: deps.venueId });
  const delaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const nowFn = deps.now ?? (() => new Date());
  const salt = deps.recipientSalt ?? '';

  async function recordFailure(
    tx: PoolConnection,
    input: DeliveryInput,
    attempt: number,
    errorMessage: string,
  ): Promise<'retry' | 'failed'> {
    if (input.retryable) {
      const decision = nextRetryDecision(attempt, nowFn(), delaysMs);
      if (!decision.exhausted) {
        await scheduleNotificationRetry(tx, input.id, attempt, decision.nextRetryAt, errorMessage);
        return 'retry';
      }
    }
    await markNotificationFailed(tx, input.id, attempt, errorMessage);
    await outbox.enqueue(tx, 'notification.failed', {
      notification_id: input.id,
      channel: input.channel,
      error: errorMessage.slice(0, 500),
    });
    return 'failed';
  }

  async function attemptInTx(tx: PoolConnection, input: DeliveryInput): Promise<'sent' | 'retry' | 'failed'> {
    const attempt = (await getNotificationAttempts(tx, input.id)) + 1;
    try {
      const result = await deps.mailSender.send(input.message);
      await markNotificationSent(tx, input.id, result.providerId, attempt);
      return 'sent';
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return recordFailure(tx, input, attempt, errorMessage);
    }
  }

  async function deliverAfterCommit(input: DeliveryInput): Promise<'sent' | 'retry' | 'failed'> {
    let providerId: string | null = null;
    let sendError = 'send_failed';
    try {
      const result = await deps.mailSender.send(input.message);
      providerId = result.providerId;
    } catch (error) {
      sendError = error instanceof Error ? error.message : String(error);
    }

    return withTransaction(deps.pool, async (tx) => {
      const attempt = (await getNotificationAttempts(tx, input.id)) + 1;
      if (providerId !== null) {
        await markNotificationSent(tx, input.id, providerId, attempt);
        return 'sent';
      }
      return recordFailure(tx, input, attempt, sendError);
    });
  }

  async function queueIntent(
    tx: PoolConnection,
    intent: NotificationIntent,
  ): Promise<{ id: string; job: DeliveryInput | null } | null> {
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
      variables: intent.storeVariables ? intent.variables : null,
    });

    const template = await findTemplate(tx, intent.template, intent.channel, intent.locale);
    if (!template) return { id, job: null };

    const rendered = renderTemplate(template, intent.variables);
    return {
      id,
      job: {
        id,
        venueId: intent.venueId,
        channel: intent.channel,
        recipient: intent.recipient,
        retryable: Boolean(intent.storeVariables && intent.variables.orderId),
        message: {
          to: intent.recipient,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        },
      },
    };
  }

  async function resolveOrderContact(tx: PoolConnection, event: EventEnvelope) {
    if (event.type === 'order.created') {
      const contact = extractOrderContact(event);
      if (contact) await saveOrderContact(tx, contact);
      return contact;
    }
    if (event.type === 'order.status_changed' && event.data.to === 'ready') {
      return findOrderContact(tx, event.data.order_id);
    }
    if (event.type === 'order.cancelled') {
      return findOrderContact(tx, event.data.order_id);
    }
    return null;
  }

  async function prepareEvent(event: EventEnvelope, tx: PoolConnection): Promise<DeliveryInput | null> {
    if (event.type === 'consent.changed') {
      if (event.data.customer_id) {
        await upsertConsent(tx, event.data.customer_id, event.data.kind, isConsentGranted(event.data.granted));
      }
      return null;
    }

    if (event.type === 'customer.erasure_requested') {
      if (event.data.customer_id) {
        await deleteNotificationsByCustomer(tx, event.data.customer_id);
        await deleteConsentsByCustomer(tx, event.data.customer_id);
        await deleteOrderContactsByCustomer(tx, event.data.customer_id);
      }
      return null;
    }

    const storedContact = await resolveOrderContact(tx, event);
    const intent = eventToNotificationIntent(event, salt, storedContact);
    if (!intent) {
      const needsSkippedRow =
        (event.type === 'order.status_changed' && event.data.to === 'ready') || event.type === 'order.cancelled';
      if (needsSkippedRow) {
        await insertNotification(tx, {
          venueId: event.venue_id,
          customerId: null,
          recipientHash: hashRecipient(`missing:${event.data.order_id}`, salt),
          phoneLast3: null,
          channel: 'email',
          template: event.type === 'order.cancelled' ? 'order_cancelled' : 'order_ready',
          locale: 'es',
          status: 'skipped',
          lastError: 'no_contact',
        });
      }
      return null;
    }

    const queued = await queueIntent(tx, intent);
    return queued?.job ?? null;
  }

  return {
    prepareEvent,
    deliverAfterCommit,

    async handleEvent(event: EventEnvelope, tx: PoolConnection): Promise<void> {
      const job = await prepareEvent(event, tx);
      if (!job) return;
      await attemptInTx(tx, job);
    },

    async sendMarketingNotification(tx: PoolConnection, input: MarketingInput): Promise<string | null> {
      const queued = await queueIntent(tx, {
        venueId: input.venueId,
        customerId: input.customerId,
        recipient: input.recipient,
        recipientHash: hashRecipient(input.recipient, salt),
        phoneLast3: extractPhoneLast3(input.channel, input.recipient),
        channel: input.channel,
        template: input.template,
        locale: input.locale,
        isMarketing: true,
        storeVariables: true,
        variables: input.variables,
      });
      if (!queued) return null;
      if (queued.job) await attemptInTx(tx, queued.job);
      return queued.id;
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
