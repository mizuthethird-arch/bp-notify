import { createHash, randomUUID } from 'node:crypto';
import { createBroker, createLogger, runMigrations, type Broker } from '@barpraza/service-kit';
import { startMysql, type MysqlHandle, type RabbitHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPushService } from '../src/application/push.service.js';
import { startNotifyConsumer } from '../src/consumers/notify.consumer.js';
import { defaultAllowedOrigins } from '../src/domain/push.js';
import { startOwnRabbit } from './helpers/own-rabbit.js';

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;
let stopConsumer: (() => Promise<void>) | undefined;
const sender = { send: vi.fn().mockResolvedValue('sent') };
const token = 'e'.repeat(32);
const mail = vi.fn().mockResolvedValue({ providerId: 'm-1' });

const envelope = (type: string, producer: string, data: Record<string, unknown>) => ({
  id: randomUUID(),
  type,
  occurred_at: new Date().toISOString(),
  producer,
  venue_id: 'venue-1',
  data,
});

async function publish(event: { id: string; type: string }) {
  const ch = await broker.confirmChannel();
  ch.publish('bp.events', event.type, Buffer.from(JSON.stringify(event)), {
    persistent: true,
    messageId: event.id,
    contentType: 'application/json',
  });
  await ch.waitForConfirms();
  await ch.close();
}

const created = (orderId: string, extra: Record<string, unknown> = {}) =>
  envelope('order.created', 'ordering', {
    order_id: orderId,
    number: 45,
    channel: 'app',
    total_cents: 1200,
    pickup_at: new Date(Date.now() + 3_600_000).toISOString(),
    customer_id: 'cus-1',
    tracking_token_hash: createHash('sha256').update(token).digest('hex'),
    ...extra,
  });

const ready = (orderId: string) =>
  envelope('order.status_changed', 'ordering', {
    order_id: orderId,
    from: 'preparing',
    to: 'ready',
    actor_kind: 'staff',
  });

async function count(table: string): Promise<number> {
  const [rows] = await db.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0]?.['n']);
}

beforeAll(async () => {
  mysql = await startMysql();
  rabbit = await startOwnRabbit();
  db = await mysql.createDatabase();
  await runMigrations(db.pool, 'migrations');
  broker = createBroker(rabbit.url, { declareExchanges: true });
  const consumer = await startNotifyConsumer({
    broker,
    pool: db.pool,
    logger: createLogger('silent'),
    mailSender: { send: mail },
    venueId: 'venue-1',
    pushService: createPushService({
      pool: db.pool,
      sender,
      venueId: 'venue-1',
      allowedOrigins: defaultAllowedOrigins('real'),
    }),
  });
  stopConsumer = consumer.stop;
});

afterAll(async () => {
  if (stopConsumer) await stopConsumer();
  await broker?.close();
  await db?.drop();
  await rabbit?.stop();
  await mysql?.stop();
});

beforeEach(async () => {
  sender.send.mockClear();
  await db.pool.query('DELETE FROM push_subscriptions');
  await db.pool.query('DELETE FROM order_tracking');
  await db.pool.query('DELETE FROM notifications');
  await db.pool.query('DELETE FROM inbox');
});

describe('web push from order events', () => {
  it('stores the order for push even without an email, then pushes when the order is ready', async () => {
    await publish(created('ord-1'));
    await vi.waitFor(async () => expect(await count('order_tracking')).toBe(1));
    await db.pool.query(
      `INSERT INTO push_subscriptions (id, venue_id, kind, scope, locale, endpoint, endpoint_hash, p256dh, auth, expires_at)
       VALUES (UUID(), 'venue-1', 'guest', 'ord-1', 'es', 'https://fcm.googleapis.com/x', SHA2('https://fcm.googleapis.com/x', 256), 'p', 'a', NULL)`,
    );
    await publish(ready('ord-1'));
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(1));
    expect(JSON.parse(sender.send.mock.calls[0]?.[1] as string).body).toBe('Tu pedido #45 está listo');
  });

  it('does not push for other status changes', async () => {
    await publish(created('ord-2'));
    await vi.waitFor(async () => expect(await count('order_tracking')).toBe(1));
    await publish(
      envelope('order.status_changed', 'ordering', {
        order_id: 'ord-2',
        from: 'new',
        to: 'preparing',
        actor_kind: 'staff',
      }),
    );
    await publish(envelope('order.cancelled', 'ordering', { order_id: 'ord-2', reason: 'x', cancelled_by: 'staff' }));
    await vi.waitFor(async () => expect(await count('inbox')).toBeGreaterThanOrEqual(3));
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('deletes the push data of a customer who asks for erasure', async () => {
    await publish(created('ord-3'));
    await vi.waitFor(async () => expect(await count('order_tracking')).toBe(1));
    await db.pool.query(
      `INSERT INTO push_subscriptions (id, venue_id, kind, scope, locale, endpoint, endpoint_hash, p256dh, auth, expires_at)
       VALUES (UUID(), 'venue-1', 'customer', 'cus-1', 'es', 'https://fcm.googleapis.com/y', SHA2('https://fcm.googleapis.com/y', 256), 'p', 'a', NULL),
              (UUID(), 'venue-1', 'guest', 'ord-3', 'es', 'https://fcm.googleapis.com/z', SHA2('https://fcm.googleapis.com/z', 256), 'p', 'a', NULL)`,
    );
    await publish(
      envelope('customer.erasure_requested', 'customers', {
        customer_id: 'cus-1',
        request_id: 'req-1',
        due_at: new Date().toISOString(),
        order_ids: ['ord-3'],
      }),
    );
    await vi.waitFor(async () => {
      expect(await count('push_subscriptions')).toBe(0);
      expect(await count('order_tracking')).toBe(0);
    });
  });
});
