import { randomUUID } from 'node:crypto';
import { runMigrations } from '@barpraza/service-kit';
import { startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createNotifyService } from '../src/application/notify.service.js';
import { extractPhoneLast3, hashRecipient, isConsentGranted } from '../src/domain/events.js';
import { hasMarketingConsent } from '../src/infrastructure/consents.repository.js';
import { findTemplate } from '../src/infrastructure/templates.repository.js';

let mysql: MysqlHandle;
let db: TestDatabase;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase();
  await runMigrations(db.pool, 'migrations');
});

afterAll(async () => {
  await db?.drop();
  await mysql?.stop();
});

beforeEach(async () => {
  await db.pool.query('DELETE FROM notifications');
  await db.pool.query('DELETE FROM customer_consents');
});

describe('notify security & privacy', () => {
  it('stores only SHA-256 recipient hash and last 3 phone digits', () => {
    const hash = hashRecipient('Ana@BarPraza.gal', 'salt');
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hash).toBe(hashRecipient('ana@barpraza.gal', 'salt'));
    expect(extractPhoneLast3('sms', '+34 612 345 678')).toBe('678');
    expect(extractPhoneLast3('whatsapp', '612345678')).toBe('678');
    expect(extractPhoneLast3('email', 'ana@barpraza.gal')).toBeNull();
    expect(extractPhoneLast3('sms', '12')).toBeNull();
    expect(isConsentGranted('true')).toBe(true);
    expect(isConsentGranted('granted')).toBe(true);
    expect(isConsentGranted('false')).toBe(false);
  });

  it('honours consent.changed for marketing and deletes rows on customer.erasure_requested', async () => {
    const sent: string[] = [];
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async (msg) => {
          sent.push(msg.to);
          return { providerId: 'p-1' };
        },
      },
      venueId: 'venue-1',
      recipientSalt: 'test-salt',
    });

    const conn = await db.pool.getConnection();
    try {
      await conn.beginTransaction();
      // Without marketing consent, marketing notification is skipped
      const skipped = await service.sendMarketingNotification(conn, {
        venueId: 'venue-1',
        customerId: 'cust-1',
        recipient: 'cust1@example.com',
        channel: 'email',
        template: 'order_confirmed',
        locale: 'es',
        variables: { orderNumber: '1', pickupAt: '13:30', totalEur: '10.00' },
      });
      expect(skipped).toBeNull();
      expect(sent).toHaveLength(0);

      // Grant marketing consent via consent.changed
      await service.handleEvent(
        {
          id: randomUUID(),
          type: 'consent.changed',
          occurred_at: new Date().toISOString(),
          producer: 'customers',
          venue_id: 'venue-1',
          data: { customer_id: 'cust-1', kind: 'marketing', granted: 'true' },
        },
        conn,
      );

      // Now marketing notification is sent and logged with hashed recipient
      const sentId = await service.sendMarketingNotification(conn, {
        venueId: 'venue-1',
        customerId: 'cust-1',
        recipient: 'cust1@example.com',
        channel: 'email',
        template: 'order_confirmed',
        locale: 'gl',
        variables: { orderNumber: '1', pickupAt: '13:30', totalEur: '10.00' },
      });
      expect(sentId).toBeTypeOf('string');
      expect(sent).toEqual(['cust1@example.com']);

      const [beforeErasure] = await conn.query<RowDataPacket[]>(
        'SELECT recipient_hash FROM notifications WHERE customer_id = ?',
        ['cust-1'],
      );
      expect(beforeErasure).toHaveLength(1);
      expect(beforeErasure[0]?.['recipient_hash']).toBe(hashRecipient('cust1@example.com', 'test-salt'));

      // Erasure deletes all rows for cust-1
      await service.handleEvent(
        {
          id: randomUUID(),
          type: 'customer.erasure_requested',
          occurred_at: new Date().toISOString(),
          producer: 'customers',
          venue_id: 'venue-1',
          data: { customer_id: 'cust-1', request_id: 'req-1', due_at: new Date().toISOString() },
        },
        conn,
      );

      const [afterNotifications] = await conn.query<RowDataPacket[]>(
        'SELECT * FROM notifications WHERE customer_id = ?',
        ['cust-1'],
      );
      const [afterConsents] = await conn.query<RowDataPacket[]>(
        'SELECT * FROM customer_consents WHERE customer_id = ?',
        ['cust-1'],
      );
      expect(afterNotifications).toHaveLength(0);
      expect(afterConsents).toHaveLength(0);

      // Non-ready status_changed, null reason cancelled, and null customer_id consent/erasure
      await service.handleEvent(
        {
          id: randomUUID(),
          type: 'order.cancelled',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: { order_id: 'ord-null-reason', reason: null, cancelled_by: null },
        },
        conn,
      );
      await service.handleEvent(
        {
          id: randomUUID(),
          type: 'order.status_changed',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: { order_id: 'ord-prep', from: 'confirmed', to: 'preparing', actor_kind: 'staff' },
        },
        conn,
      );
      await service.handleEvent(
        {
          id: randomUUID(),
          type: 'consent.changed',
          occurred_at: new Date().toISOString(),
          producer: 'customers',
          venue_id: 'venue-1',
          data: { customer_id: null, kind: 'marketing', granted: 'true' },
        },
        conn,
      );
      await service.handleEvent(
        {
          id: randomUUID(),
          type: 'customer.erasure_requested',
          occurred_at: new Date().toISOString(),
          producer: 'customers',
          venue_id: 'venue-1',
          data: { customer_id: null, request_id: 'req-2', due_at: new Date().toISOString() },
        },
        conn,
      );

      // Missing template inserts notification row without crashing when consent is granted
      await service.handleEvent(
        {
          id: randomUUID(),
          type: 'consent.changed',
          occurred_at: new Date().toISOString(),
          producer: 'customers',
          venue_id: 'venue-1',
          data: { customer_id: 'cust-2', kind: 'marketing', granted: 'true' },
        },
        conn,
      );
      const missingTplId = await service.sendMarketingNotification(conn, {
        venueId: 'venue-1',
        customerId: 'cust-2',
        recipient: 'c2@example.com',
        channel: 'email',
        template: 'non_existent_template',
        locale: 'gl',
        variables: {},
      });
      expect(missingTplId).toBeTypeOf('string');

      // Template lookup fallback to 'es' and null when missing
      await conn.query(
        "INSERT INTO notification_templates (`key`, channel, locale, subject, body) VALUES ('es_only', 'email', 'es', 'S', 'B')",
      );
      expect(await findTemplate(conn, 'es_only', 'email', 'gl')).toEqual({ subject: 'S', body: 'B' });
      expect(await findTemplate(conn, 'no_such_key', 'email', 'gl')).toBeNull();
      expect(await findTemplate(conn, 'no_such_key', 'email', 'es')).toBeNull();
      expect(await hasMarketingConsent(conn, 'never-seen-customer')).toBe(false);
      await service.handleEvent(
        {
          id: randomUUID(),
          type: 'consent.changed',
          occurred_at: new Date().toISOString(),
          producer: 'customers',
          venue_id: 'venue-1',
          data: { customer_id: 'cust-revoked', kind: 'marketing', granted: 'false' },
        },
        conn,
      );
      expect(await hasMarketingConsent(conn, 'cust-revoked')).toBe(false);

      await conn.commit();
    } finally {
      conn.release();
    }
  });
});
