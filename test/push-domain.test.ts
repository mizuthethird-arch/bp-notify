import { describe, expect, it } from 'vitest';
import {
  GUEST_GRACE_MS,
  defaultAllowedOrigins,
  guestExpiresAt,
  isAllowedEndpoint,
  readyPayload,
  subscribeSchema,
} from '../src/domain/push.js';

const REAL = defaultAllowedOrigins('real');
const MOCK = defaultAllowedOrigins('mock');
const keys = { p256dh: 'BKey', auth: 'authKey' };

describe('isAllowedEndpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
  ])('accepts %s with the real list', (endpoint) => {
    expect(isAllowedEndpoint(endpoint, REAL)).toBe(true);
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://evil.example/fcm.googleapis.com',
    'https://fcm.googleapis.com.evil.example/x',
    'https://user:pass@fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'http://169.254.169.254/latest/meta-data',
    'http://localhost:3000/x',
    'https://10.0.0.5/x',
    'ftp://fcm.googleapis.com/x',
    'not a url',
    '',
  ])('refuses %s', (endpoint) => {
    expect(isAllowedEndpoint(endpoint, REAL)).toBe(false);
  });

  it('accepts only the push sink in mock mode', () => {
    expect(isAllowedEndpoint('http://push-sink:4030/push/abc', MOCK)).toBe(true);
    expect(isAllowedEndpoint('https://fcm.googleapis.com/x', MOCK)).toBe(false);
    expect(isAllowedEndpoint('http://push-sink:9999/push/abc', MOCK)).toBe(false);
  });
});

describe('subscribeSchema', () => {
  const subscription = { endpoint: 'https://fcm.googleapis.com/x', keys };

  it('accepts a guest with the order and its token, and defaults the locale to es', () => {
    const parsed = subscribeSchema.parse({
      kind: 'guest',
      order_id: 'ord-1',
      tracking_token: 'a'.repeat(32),
      subscription,
    });
    expect(parsed.locale).toBe('es');
  });

  it('accepts a customer and a staff device without order fields', () => {
    expect(subscribeSchema.safeParse({ kind: 'customer', subscription, locale: 'gl' }).success).toBe(true);
    expect(subscribeSchema.safeParse({ kind: 'staff', subscription }).success).toBe(true);
  });

  it.each([
    ['a guest without the order', { kind: 'guest', tracking_token: 'a'.repeat(32), subscription }],
    ['a guest with a short token', { kind: 'guest', order_id: 'o', tracking_token: 'abc', subscription }],
    ['an unknown kind', { kind: 'admin', subscription }],
    ['extra fields', { kind: 'staff', subscription, role: 'owner' }],
    ['a missing subscription', { kind: 'staff' }],
    ['keys without auth', { kind: 'staff', subscription: { endpoint: subscription.endpoint, keys: { p256dh: 'x' } } }],
    ['an unknown locale', { kind: 'staff', subscription, locale: 'fr' }],
    [
      'a huge endpoint',
      { kind: 'staff', subscription: { endpoint: `https://fcm.googleapis.com/${'a'.repeat(3000)}`, keys } },
    ],
  ])('refuses %s', (_name, body) => {
    expect(subscribeSchema.safeParse(body).success).toBe(false);
  });
});

describe('readyPayload and guestExpiresAt', () => {
  it('writes the ready text in Spanish and Galician with the order link', () => {
    expect(JSON.parse(readyPayload({ locale: 'es', orderNumber: 45, orderId: 'ord-1' }))).toEqual({
      title: 'Bar Praza',
      body: 'Tu pedido #45 está listo',
      tag: 'order-ord-1',
      url: '/pedido?id=ord-1',
    });
    expect(JSON.parse(readyPayload({ locale: 'gl', orderNumber: 7, orderId: 'ord-2' })).body).toBe(
      'O teu pedido #7 está listo',
    );
  });

  it('expires a guest subscription 24 hours after the pickup time', () => {
    const pickup = new Date('2026-12-07T12:30:00.000Z');
    expect(GUEST_GRACE_MS).toBe(86_400_000);
    expect(guestExpiresAt(pickup)).toEqual(new Date('2026-12-08T12:30:00.000Z'));
  });
});
