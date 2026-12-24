import { createOutbox, withTransaction, type DbPool, type EventEnvelope } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import {
  eventToNotificationIntent,
  extractOrderContact,
  hashRecipient,
  isConsentGranted,
  type NotificationChannel,
  type NotificationIntent,
} from '../domain/events.js';
import { LOW_RATING } from '../domain/alerts.js';
import { safeSendError } from '../domain/error-meta.js';
import { DEFAULT_RETRY_DELAYS_MS, nextRetryDecision } from '../domain/retry.js';
import { setOrderStatus } from '../infrastructure/alerts.repository.js';
import { deletePushByCustomer, findOrderTracking, saveOrderTracking } from '../infrastructure/push.repository.js';
import { deleteConsentsByCustomer, upsertConsent } from '../infrastructure/consents.repository.js';
import {
  deleteOrderContactsByCustomer,
  findOrderContact,
  findPhonesOfCustomer,
  saveOrderContact,
} from '../infrastructure/contacts.repository.js';
import {
  FIRST_SEND_GRACE_MINUTES,
  deleteNotificationsByCustomer,
  getNotificationAttempts,
  insertNotification,
  markNotificationFailed,
  markNotificationSent,
  queueSmsInstead,
  scheduleNotificationRetry,
} from '../infrastructure/notifications.repository.js';
import { deleteOptIn } from '../infrastructure/opt-ins.repository.js';
import { renderStored } from '../infrastructure/templates.repository.js';
import type { IsEnabled } from '../infrastructure/flags.js';
import type { MailMessage, MailSender } from '../ports/mail.js';
import type { SmsSender } from '../ports/sms.js';
import type { WhatsappSender } from '../ports/whatsapp.js';

export interface NotifyServiceDeps {
  pool: DbPool;
  mailSender: MailSender;
  whatsappSender?: WhatsappSender;
  smsSender?: SmsSender;
  isEnabled?: IsEnabled;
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

/**
 * Coordinates event preparation, template rendering, consent/erasure, and post-commit delivery.
 *
 * Order rows are queued due immediately (next_retry_at = NOW) and sent by the retry worker.
 * Non-retryable export rows use a 2-minute grace lease and are sent post-commit via deliverAfterCommit.
 */
export function createNotifyService(deps: NotifyServiceDeps) {
  const outbox = createOutbox({ producer: 'notify', venueId: deps.venueId });
  const delaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const nowFn = deps.now ?? (() => new Date());
  const salt = deps.recipientSalt ?? '';

  async function send({ id, channel, message }: DeliveryInput): Promise<{ providerId: string }> {
    if (channel === 'email') return deps.mailSender.send(message);
    const sender: SmsSender | undefined = channel === 'sms' ? deps.smsSender : deps.whatsappSender;
    if (!sender) throw new Error('provider_missing');
    return sender.send({ to: message.to, text: message.text, notificationId: id });
  }

  /** Hands a WhatsApp message that failed over to SMS at once, so the customer does not wait for the retries. */
  async function handedToSms(tx: PoolConnection, { id, channel }: DeliveryInput): Promise<boolean> {
    return (
      channel === 'whatsapp' && (await deps.isEnabled?.('channels.sms')) === true && (await queueSmsInstead(tx, id))
    );
  }

  async function recordFailure(
    tx: PoolConnection,
    input: DeliveryInput,
    attempt: number,
    errorMessage: string,
  ): Promise<'retry' | 'failed'> {
    if (input.retryable && !(await handedToSms(tx, input))) {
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

  async function deliverAfterCommit(input: DeliveryInput): Promise<'sent' | 'retry' | 'failed'> {
    let providerId: string | null = null;
    let sendError = 'send_failed';
    try {
      const result = await send(input);
      providerId = result.providerId;
    } catch (error) {
      sendError = safeSendError(error);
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
  ): Promise<{ id: string; job: DeliveryInput | null }> {
    const retryable = Boolean(intent.storeVariables && intent.variables.orderId);
    const id = await insertNotification(tx, {
      venueId: intent.venueId,
      customerId: intent.customerId,
      recipientHash: intent.recipientHash,
      phoneLast3: intent.phoneLast3,
      channel: intent.channel,
      template: intent.template,
      locale: intent.locale,
      graceMinutes: retryable ? 0 : FIRST_SEND_GRACE_MINUTES,
      variables: intent.storeVariables ? intent.variables : null,
    });

    if (retryable) return { id, job: null };

    const rendered = await renderStored(tx, intent.template, intent.channel, intent.locale, intent.variables);
    if (!rendered) return { id, job: null };

    return {
      id,
      job: {
        id,
        venueId: intent.venueId,
        channel: intent.channel,
        recipient: intent.recipient,
        retryable: false,
        message: { to: intent.recipient, ...rendered },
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
    if (event.type === 'order.collected') {
      const contact = await findOrderContact(tx, event.data.order_id);
      const tracking = await findOrderTracking(tx, event.data.order_id);
      return contact && tracking ? { ...contact, orderNumber: tracking.orderNumber } : null;
    }
    return null;
  }

  async function trackOrderStatus(tx: PoolConnection, event: EventEnvelope): Promise<void> {
    if (event.type === 'order.status_changed') await setOrderStatus(tx, event.data.order_id, event.data.to);
    if (event.type === 'order.cancelled') await setOrderStatus(tx, event.data.order_id, 'cancelled');
    if (event.type === 'order.collected') await setOrderStatus(tx, event.data.order_id, 'collected');
  }

  async function prepareEvent(event: EventEnvelope, tx: PoolConnection): Promise<DeliveryInput | null> {
    if (event.type === 'consent.changed') {
      if (event.data.customer_id) {
        await upsertConsent(tx, event.data.customer_id, event.data.kind, isConsentGranted(event.data.granted));
      }
      return null;
    }

    if (event.type === 'feedback.received') {
      if (event.data.rating <= LOW_RATING) {
        await outbox.enqueue(tx, 'alert.raised', {
          kind: 'low_rating',
          roles: ['owner'],
          order_id: event.data.order_id,
          number: event.data.number,
          rating: event.data.rating,
        });
      }
      return null;
    }

    if (event.type === 'customer.erasure_requested') {
      if (event.data.customer_id) {
        await deleteNotificationsByCustomer(tx, event.data.customer_id);
        await deleteConsentsByCustomer(tx, event.data.customer_id);
        for (const phone of await findPhonesOfCustomer(tx, event.data.customer_id)) {
          await deleteOptIn(tx, hashRecipient(phone, salt));
        }
        await deleteOrderContactsByCustomer(tx, event.data.customer_id);
        await deletePushByCustomer(tx, event.data.customer_id);
      }
      await outbox.enqueue(tx, 'erasure.done', { request_id: event.data.request_id, service: 'notify' });
      return null;
    }

    if (event.type === 'order.created') {
      await saveOrderTracking(tx, {
        orderId: event.data.order_id,
        venueId: event.venue_id,
        orderNumber: event.data.number,
        customerId: event.data.customer_id ?? null,
        trackingTokenHash: event.data.tracking_token_hash ?? null,
        pickupAt: new Date(event.data.pickup_at),
      });
    }

    await trackOrderStatus(tx, event);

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
    return queued.job;
  }

  return {
    prepareEvent,
    deliverAfterCommit,
  };
}
