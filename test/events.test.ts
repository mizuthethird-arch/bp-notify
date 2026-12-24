import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eventToNotificationIntent, extractOrderContact, hashRecipient } from '../src/domain/events.js';

function envelope<T>(type: string, producer: string, data: T) {
  return {
    id: randomUUID(),
    type,
    occurred_at: '2026-12-07T12:00:00.000Z',
    producer,
    venue_id: 'venue-1',
    data,
  } as Parameters<typeof eventToNotificationIntent>[0];
}

describe('eventToNotificationIntent', () => {
  it('builds an email intent with real contact and gl locale for order.created', () => {
    const intent = eventToNotificationIntent(
      envelope('order.created', 'ordering', {
        order_id: 'ord-1',
        number: 42,
        channel: 'pwa',
        total_cents: 1550,
        pickup_at: '2026-12-07T13:30:00.000Z',
        customer_email: 'ana@example.com',
        customer_id: 'cust-1',
        locale: 'gl',
      }),
      'salt',
    );

    expect(intent).toMatchObject({
      venueId: 'venue-1',
      customerId: 'cust-1',
      recipient: 'ana@example.com',
      recipientHash: hashRecipient('ana@example.com', 'salt'),
      channel: 'email',
      template: 'order_confirmed',
      locale: 'gl',
      isMarketing: false,
      variables: {
        orderNumber: '42',
        pickupAt: '2026-12-07T13:30:00.000Z',
        totalEur: '15.50',
      },
    });
  });

  it('returns null for order.created when customer_email is null or missing', () => {
    const withNull = eventToNotificationIntent(
      envelope('order.created', 'ordering', {
        order_id: 'ord-2',
        number: 43,
        channel: 'pwa',
        total_cents: 500,
        pickup_at: '2026-12-07T13:30:00.000Z',
        customer_email: null,
        customer_id: null,
      }),
    );
    expect(withNull).toBeNull();

    const withoutEmail = eventToNotificationIntent(
      envelope('order.created', 'ordering', {
        order_id: 'ord-3',
        number: 44,
        channel: 'pwa',
        total_cents: 500,
        pickup_at: '2026-12-07T13:30:00.000Z',
      }),
    );
    expect(withoutEmail).toBeNull();
  });

  it('returns null for staff.invited', () => {
    const intent = eventToNotificationIntent(
      envelope('staff.invited', 'identity', {
        staff_id: 'staff-1',
        venue_id: 'venue-1',
        email: 'staff@barpraza.gal',
        expires_at: '2026-12-08T12:00:00.000Z',
      }),
    );
    expect(intent).toBeNull();
  });

  it('builds a receipt when the order is collected, only with a stored email', () => {
    const collected = envelope('order.collected', 'ordering', {
      order_id: 'ord-1',
      customer_id: null,
      total_cents: 1250,
    });
    const contact = { email: 'ana@example.com', customerId: null, locale: 'gl' as const, orderNumber: 45 };
    expect(eventToNotificationIntent(collected, 'salt', contact)).toMatchObject({
      template: 'order_receipt',
      recipient: 'ana@example.com',
      locale: 'gl',
      variables: { orderId: 'ord-1', orderNumber: '45', total: '12,50\u00a0€' },
    });
    expect(eventToNotificationIntent(collected, 'salt', { ...contact, email: null })).toBeNull();
    expect(eventToNotificationIntent(collected, 'salt', null)).toBeNull();
  });

  it('builds a data_export intent for customer.export_ready in the event locale', () => {
    const intent = eventToNotificationIntent(
      envelope('customer.export_ready', 'customers', {
        customer_id: 'cust-9',
        email: 'xose@example.com',
        export_url: 'https://exports.barpraza.gal/secret-token',
        expires_at: '2026-12-08T12:00:00.000Z',
        locale: 'gl',
      }),
      'salt',
    );

    expect(intent).toMatchObject({
      customerId: 'cust-9',
      recipient: 'xose@example.com',
      recipientHash: hashRecipient('xose@example.com', 'salt'),
      channel: 'email',
      template: 'data_export',
      locale: 'gl',
      variables: {
        exportUrl: 'https://exports.barpraza.gal/secret-token',
      },
    });
  });

  it('returns null for extractOrderContact on other events and for order_ready/cancelled without stored contact', () => {
    const ready = envelope('order.status_changed', 'ordering', {
      order_id: 'ord-x',
      from: 'preparing',
      to: 'ready',
      actor_kind: 'staff',
    });
    const cancelled = envelope('order.cancelled', 'ordering', {
      order_id: 'ord-x',
      reason: null,
      cancelled_by: null,
    });
    expect(extractOrderContact(ready)).toBeNull();
    expect(eventToNotificationIntent(ready, '', null)).toBeNull();
    expect(eventToNotificationIntent(cancelled, '', null)).toBeNull();
    const contact = { email: 'a@b.test', customerId: null, locale: 'es' as const, orderNumber: 45 };
    expect(eventToNotificationIntent(cancelled, '', contact)?.variables).toEqual({
      orderId: 'ord-x',
      orderNumber: '45',
      reason: '-',
    });
    const cancelledFor = (reason: string, locale: 'es' | 'gl') => {
      const event = envelope('order.cancelled', 'ordering', { order_id: 'ord-x', reason, cancelled_by: null });
      return eventToNotificationIntent(event, '', { ...contact, locale })?.variables['reason'];
    };
    expect(cancelledFor('stock_refused', 'es')).toBe('se ha agotado un plato');
    expect(cancelledFor('saga_failed', 'gl')).toBe('non puidemos confirmalo');
    expect(cancelledFor('Cerramos antes', 'gl')).toBe('Cerramos antes');
    expect(eventToNotificationIntent(ready, '', contact)?.variables).toEqual({ orderId: 'ord-x', orderNumber: '45' });
  });
});
