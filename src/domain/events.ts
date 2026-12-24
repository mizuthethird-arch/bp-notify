import { createHash } from 'node:crypto';
import type { EventEnvelope } from '@barpraza/service-kit';
import { phoneDigits } from './phone.js';

export type NotificationChannel = 'email' | 'push' | 'sms' | 'whatsapp';
export type Locale = 'es' | 'gl';

/** Stored customer contact for an order. */
export interface StoredOrderContact {
  orderId: string;
  venueId: string;
  email: string | null;
  phone: string | null;
  customerId: string | null;
  locale: Locale;
}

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
  storeVariables: boolean;
  variables: Record<string, string>;
}

/** Normalizes any locale string to 'gl' or 'es'. */
export function normalizeLocale(locale?: string | null): Locale {
  return locale === 'gl' ? 'gl' : 'es';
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

/** Reads the consent.changed granted value, a boolean or an older text such as "granted". */
export function isConsentGranted(granted: string | boolean): boolean {
  if (typeof granted === 'boolean') return granted;
  const normalized = granted.trim().toLowerCase();
  return normalized === 'true' || normalized === 'granted' || normalized === '1';
}

/** True for one plain address: no spaces, commas, angle brackets or line breaks, and a domain with a dot. */
export function isDeliverableEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@,<>;"]+@[^\s@,<>;"]+\.[^\s@,<>;"]+$/.test(email);
}

/** Extracts order contact details from order.created when a usable email or phone is present. */
export function extractOrderContact(event: EventEnvelope): StoredOrderContact | null {
  if (event.type !== 'order.created') return null;
  const address = event.data.customer_email?.trim();
  const email = address && isDeliverableEmail(address) ? address : null;
  const digits = phoneDigits(event.data.customer_phone ?? '');
  const phone = /^\d{10,15}$/.test(digits) ? digits : null;
  if (email === null && phone === null) return null;
  return {
    orderId: event.data.order_id,
    venueId: event.venue_id,
    email,
    phone,
    customerId: event.data.customer_id ?? null,
    locale: normalizeLocale(event.data.locale),
  };
}

function buildIntent(params: {
  venueId: string;
  customerId: string | null;
  recipient: string;
  salt: string;
  template: string;
  locale: Locale;
  storeVariables: boolean;
  variables: Record<string, string>;
}): NotificationIntent {
  return {
    venueId: params.venueId,
    customerId: params.customerId,
    recipient: params.recipient,
    recipientHash: hashRecipient(params.recipient, params.salt),
    phoneLast3: null,
    channel: 'email',
    template: params.template,
    locale: params.locale,
    isMarketing: false,
    storeVariables: params.storeVariables,
    variables: params.variables,
  };
}

const REASONS: Record<string, Record<Locale, string>> = {
  stock_refused: { es: 'se ha agotado un plato', gl: 'esgotouse un prato' },
  payment_failed: { es: 'no se pudo cobrar', gl: 'non se puido cobrar' },
  payment_timeout: { es: 'el pago no llegó a tiempo', gl: 'o pagamento non chegou a tempo' },
  saga_failed: { es: 'no pudimos confirmarlo', gl: 'non puidemos confirmalo' },
};

/** Writes the code of an automatic cancellation in words, and leaves what the staff wrote as it is. */
function reasonText(reason: string | null, locale: Locale): string {
  if (!reason) return '-';
  return REASONS[reason]?.[locale] ?? reason;
}

const euros = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });

/** Maps a domain event to a notification intent, or null if the event does not trigger one. */
export function eventToNotificationIntent(
  event: EventEnvelope,
  salt = '',
  storedContact?: (Pick<StoredOrderContact, 'email' | 'customerId' | 'locale'> & { orderNumber: number }) | null,
): NotificationIntent | null {
  if (event.type === 'order.created') {
    const contact = extractOrderContact(event);
    if (!contact?.email) return null;
    return buildIntent({
      venueId: event.venue_id,
      customerId: contact.customerId,
      recipient: contact.email,
      salt,
      template: 'order_confirmed',
      locale: contact.locale,
      storeVariables: true,
      variables: {
        orderId: event.data.order_id,
        orderNumber: String(event.data.number),
        pickupAt: event.data.pickup_at,
        totalEur: (event.data.total_cents / 100).toFixed(2),
      },
    });
  }

  if (event.type === 'order.status_changed' && event.data.to === 'ready') {
    if (!storedContact?.email) return null;
    return buildIntent({
      venueId: event.venue_id,
      customerId: storedContact.customerId,
      recipient: storedContact.email,
      salt,
      template: 'order_ready',
      locale: storedContact.locale,
      storeVariables: true,
      variables: { orderId: event.data.order_id, orderNumber: String(storedContact.orderNumber) },
    });
  }

  if (event.type === 'order.cancelled') {
    if (!storedContact?.email) return null;
    return buildIntent({
      venueId: event.venue_id,
      customerId: storedContact.customerId,
      recipient: storedContact.email,
      salt,
      template: 'order_cancelled',
      locale: storedContact.locale,
      storeVariables: true,
      variables: {
        orderId: event.data.order_id,
        orderNumber: String(storedContact.orderNumber),
        reason: reasonText(event.data.reason, storedContact.locale),
      },
    });
  }

  if (event.type === 'order.collected') {
    if (!storedContact?.email) return null;
    return buildIntent({
      venueId: event.venue_id,
      customerId: storedContact.customerId,
      recipient: storedContact.email,
      salt,
      template: 'order_receipt',
      locale: storedContact.locale,
      storeVariables: true,
      variables: {
        orderId: event.data.order_id,
        orderNumber: String(storedContact.orderNumber),
        total: euros.format(event.data.total_cents / 100),
      },
    });
  }

  if (event.type === 'customer.export_ready') {
    return buildIntent({
      venueId: event.venue_id,
      customerId: event.data.customer_id,
      recipient: event.data.email,
      salt,
      template: 'data_export',
      locale: normalizeLocale(event.data.locale),
      storeVariables: false,
      variables: { exportUrl: event.data.export_url },
    });
  }

  return null;
}
