import { createHash } from 'node:crypto';
import type { EventEnvelope } from '@barpraza/service-kit';

export type NotificationChannel = 'email' | 'push' | 'sms' | 'whatsapp';
export type Locale = 'es' | 'gl';

/** Domain description of a notification triggered by a consumed domain event. */
export interface NotificationIntent {
  venueId: string;
  customerId: string | null;
  recipient: string;
  recipientHash: string;
  phoneLast3: string | null;
  channel: NotificationChannel;
  template: string;
  locale: Locale;
  isMarketing: boolean;
  variables: Record<string, string>;
}

/** Computes a SHA-256 hex digest of a recipient identifier so raw PII is not stored in logs. */
export function hashRecipient(recipient: string, salt = ''): string {
  return createHash('sha256').update(`${salt}:${recipient.trim().toLowerCase()}`).digest('hex');
}

/** Extracts the last 3 digits of a phone number, or null for non-phone channels. */
export function extractPhoneLast3(channel: NotificationChannel, recipient: string): string | null {
  if (channel !== 'sms' && channel !== 'whatsapp') return null;
  const digits = recipient.replace(/\D/g, '');
  return digits.length >= 3 ? digits.slice(-3) : null;
}

/** Parses the consent.changed granted string into a boolean. */
export function isConsentGranted(granted: string): boolean {
  const normalized = granted.trim().toLowerCase();
  return normalized === 'true' || normalized === 'granted' || normalized === '1';
}

/** Maps a domain event to a notification intent, or null if the event does not trigger one. */
export function eventToNotificationIntent(event: EventEnvelope, salt = ''): NotificationIntent | null {
  if (event.type === 'order.created') {
    const recipient = `order-${event.data.order_id}@orders.barpraza.gal`;
    return {
      venueId: event.venue_id,
      customerId: null,
      recipient,
      recipientHash: hashRecipient(recipient, salt),
      phoneLast3: null,
      channel: 'email',
      template: 'order_confirmed',
      locale: 'es',
      isMarketing: false,
      variables: {
        orderNumber: String(event.data.number),
        pickupAt: event.data.pickup_at,
        totalEur: (event.data.total_cents / 100).toFixed(2),
      },
    };
  }

  if (event.type === 'order.status_changed' && event.data.to === 'ready') {
    const recipient = `order-${event.data.order_id}@orders.barpraza.gal`;
    return {
      venueId: event.venue_id,
      customerId: null,
      recipient,
      recipientHash: hashRecipient(recipient, salt),
      phoneLast3: null,
      channel: 'email',
      template: 'order_ready',
      locale: 'es',
      isMarketing: false,
      variables: {
        orderId: event.data.order_id,
      },
    };
  }

  if (event.type === 'order.cancelled') {
    const recipient = `order-${event.data.order_id}@orders.barpraza.gal`;
    return {
      venueId: event.venue_id,
      customerId: null,
      recipient,
      recipientHash: hashRecipient(recipient, salt),
      phoneLast3: null,
      channel: 'email',
      template: 'order_cancelled',
      locale: 'es',
      isMarketing: false,
      variables: {
        orderId: event.data.order_id,
        reason: event.data.reason ?? '',
      },
    };
  }

  if (event.type === 'staff.invited') {
    return {
      venueId: event.venue_id,
      customerId: null,
      recipient: event.data.email,
      recipientHash: hashRecipient(event.data.email, salt),
      phoneLast3: null,
      channel: 'email',
      template: 'staff_invited',
      locale: 'es',
      isMarketing: false,
      variables: {
        staffId: event.data.staff_id,
        expiresAt: event.data.expires_at,
      },
    };
  }

  return null;
}
