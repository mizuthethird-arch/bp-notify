import type { DbPool, EventEnvelope } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import { extractOrderContact, extractPhoneLast3, hashRecipient, type StoredOrderContact } from '../domain/events.js';
import { findOrderContact } from '../infrastructure/contacts.repository.js';
import type { IsEnabled } from '../infrastructure/flags.js';
import {
  FIRST_SEND_GRACE_MINUTES,
  insertNotification,
  settleNotification,
} from '../infrastructure/notifications.repository.js';
import { isOptedIn } from '../infrastructure/opt-ins.repository.js';
import { findOrderTracking } from '../infrastructure/push.repository.js';

export interface OrderMessagesDeps {
  pool: DbPool;
  recipientSalt: string;
  isEnabled: IsEnabled;
}

const pickupTime = new Intl.DateTimeFormat('es-ES', {
  timeZone: 'Europe/Madrid',
  hour: '2-digit',
  minute: '2-digit',
});

/** Queues the WhatsApp and SMS messages of an order. The retry worker sends them. */
export function createOrderMessagesService({ pool, recipientSalt, isEnabled }: OrderMessagesDeps) {
  const hashOf = (phone: string) => hashRecipient(phone, recipientSalt);
  const canWhatsapp = async (tx: PoolConnection, phone: string) =>
    (await isEnabled('channels.whatsapp')) && (await isOptedIn(tx, hashOf(phone)));

  function queue(
    tx: PoolConnection,
    { venueId, customerId, locale }: StoredOrderContact,
    phone: string,
    message: {
      channel: 'whatsapp' | 'sms';
      template: string;
      variables: Record<string, string>;
      graceMinutes: number;
    },
  ): Promise<string> {
    return insertNotification(tx, {
      venueId,
      customerId,
      locale,
      recipientHash: hashOf(phone),
      phoneLast3: extractPhoneLast3(message.channel, phone),
      ...message,
    });
  }

  return {
    /** Confirms a new order on WhatsApp to a customer who wrote to the bar there. */
    async onCreated(tx: PoolConnection, event: Extract<EventEnvelope, { type: 'order.created' }>): Promise<void> {
      const contact = extractOrderContact(event);
      if (!contact?.phone || !(await canWhatsapp(tx, contact.phone))) return;
      await queue(tx, contact, contact.phone, {
        channel: 'whatsapp',
        template: 'order_confirmed',
        variables: {
          orderId: event.data.order_id,
          orderNumber: String(event.data.number),
          pickupTime: pickupTime.format(new Date(event.data.pickup_at)),
        },
        graceMinutes: 0,
      });
    },

    /** Queues "ready" on WhatsApp or by SMS, held back until the push is tried. Answers null when no message fits. */
    async onReady(tx: PoolConnection, orderId: string): Promise<string | null> {
      const contact = await findOrderContact(tx, orderId);
      if (!contact?.phone) return null;
      const channel = (await canWhatsapp(tx, contact.phone))
        ? 'whatsapp'
        : (await isEnabled('channels.sms'))
          ? 'sms'
          : null;
      if (channel === null) return null;
      const tracking = await findOrderTracking(tx, orderId);
      return queue(tx, contact, contact.phone, {
        channel,
        template: 'order_ready',
        variables: { orderId, orderNumber: String(tracking?.orderNumber ?? '') },
        graceMinutes: FIRST_SEND_GRACE_MINUTES,
      });
    },

    /** Drops the held message when a push reached a device, or lets it go now. */
    async afterPush(id: string, pushed: number): Promise<void> {
      await settleNotification(pool, id, pushed > 0);
    },
  };
}

export type OrderMessagesService = ReturnType<typeof createOrderMessagesService>;
