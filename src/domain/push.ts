import { z } from 'zod';
import type { Locale } from './events.js';

export const GUEST_GRACE_MS = 24 * 60 * 60 * 1000;

const REAL_ORIGINS = [
  'https://fcm.googleapis.com',
  'https://updates.push.services.mozilla.com',
  'https://*.push.services.mozilla.com',
  'https://web.push.apple.com',
  'https://*.push.apple.com',
  'https://*.notify.windows.com',
];
const MOCK_ORIGINS = ['http://push-sink:4030'];

/** Origins a subscription endpoint may point to: the real push services, or only the push sink in mock mode. */
export function defaultAllowedOrigins(provider: 'mock' | 'real'): string[] {
  return provider === 'real' ? [...REAL_ORIGINS] : [...MOCK_ORIGINS];
}

function matchesOrigin(url: URL, pattern: string): boolean {
  const [scheme = '', rest = ''] = pattern.split('://');
  const [hostPattern = '', port = ''] = rest.split(':');
  if (url.protocol !== `${scheme}:` || url.port !== port) return false;
  if (hostPattern.startsWith('*.')) return url.hostname.endsWith(hostPattern.slice(1));
  return url.hostname === hostPattern;
}

/** True only for an https (or listed) endpoint on an allowed push service, without credentials or an own port. */
export function isAllowedEndpoint(endpoint: string, allowedOrigins: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '') return false;
  return allowedOrigins.some((pattern) => matchesOrigin(url, pattern));
}

const subscription = z
  .object({
    endpoint: z.string().min(1).max(2048),
    keys: z.object({ p256dh: z.string().min(1).max(128), auth: z.string().min(1).max(64) }).strict(),
  })
  .strict();

const locale = z.enum(['es', 'gl']).default('es');

export const subscribeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('guest'),
      order_id: z.string().min(1).max(64),
      tracking_token: z.string().regex(/^[0-9a-f]{32}$/),
      locale,
      subscription,
    })
    .strict(),
  z.object({ kind: z.literal('customer'), locale, subscription }).strict(),
  z.object({ kind: z.literal('staff'), locale, subscription }).strict(),
]);

export type SubscribeInput = z.infer<typeof subscribeSchema>;

const READY_TEXT: Record<Locale, (number: number) => string> = {
  es: (number) => `Tu pedido #${String(number)} está listo`,
  gl: (number) => `O teu pedido #${String(number)} está listo`,
};

/** The JSON a browser shows when the order is ready. */
export function readyPayload(input: { locale: Locale; orderNumber: number; orderId: string }): string {
  return JSON.stringify({
    title: 'Bar Praza',
    body: READY_TEXT[input.locale](input.orderNumber),
    tag: `order-${input.orderId}`,
    url: `/pedido?id=${input.orderId}`,
  });
}

export interface CustomerPush {
  body: string;
  url: string;
  /** A repeated message with the same tag replaces the one on the phone. */
  tag: string;
}

/** The JSON a browser shows for a message to a customer. */
export const customerPayload = (message: CustomerPush): string => JSON.stringify({ title: 'Bar Praza', ...message });

/** When a guest subscription stops: 24 hours after the pickup time. */
export function guestExpiresAt(pickupAt: Date): Date {
  return new Date(pickupAt.getTime() + GUEST_GRACE_MS);
}
