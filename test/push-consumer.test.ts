import { createHash, randomUUID } from 'node:crypto';
import { createBroker, createLogger, createPool, runMigrations, type Broker, type DbPool } from '@barpraza/service-kit';
import {
  expectEventMatches,
  startMysql,
  type MysqlHandle,
  type RabbitHandle,
  type TestDatabase,
} from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAlertService, type AlertService } from '../src/application/alerts.service.js';
import { createOrderMessagesService } from '../src/application/order-messages.service.js';
import { createPushService } from '../src/application/push.service.js';
import { startNotifyConsumer } from '../src/consumers/notify.consumer.js';
import { defaultAllowedOrigins } from '../src/domain/push.js';
import { startOwnRabbit } from './helpers/own-rabbit.js';

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;
let alerts: AlertService;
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
  expectEventMatches(event, event.type);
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

/** Starts the consumer with every service on the same pool, as main does. */
async function startConsumer(pool: DbPool) {
  const pushService = createPushService({
    pool,
    sender,
    venueId: 'venue-1',
    allowedOrigins: defaultAllowedOrigins('real'),
  });
  const alertService = createAlertService({ pool, venueId: 'venue-1', push: pushService });
  const consumer = await startNotifyConsumer({
    broker,
    pool,
    logger: createLogger('silent'),
    mailSender: { send: mail },
    venueId: 'venue-1',
    pushService,
    alertService,
    orderMessages: createOrderMessagesService({
      pool,
      recipientSalt: '',
      isEnabled: () => Promise.resolve(true),
    }),
  });
  return { alertService, stop: consumer.stop };
}

beforeAll(async () => {
  mysql = await startMysql();
  rabbit = await startOwnRabbit();
  db = await mysql.createDatabase();
  await runMigrations(db.pool, 'migrations');
  broker = createBroker(rabbit.url, { declareExchanges: true });
  const consumer = await startConsumer(db.pool);
  alerts = consumer.alertService;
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

  it('lets the SMS go only when the order has no device for a push', async () => {
    const smsRow = async () => {
      const [rows] = await db.pool.query<RowDataPacket[]>(
        "SELECT status, last_error, next_retry_at <= NOW(3) AS is_due FROM notifications WHERE channel = 'sms'",
      );
      return rows[0];
    };
    await publish(created('ord-4', { customer_phone: '600000123' }));
    await publish(ready('ord-4'));
    await vi.waitFor(async () => expect(await smsRow()).toMatchObject({ status: 'queued', is_due: 1 }));

    await db.pool.query('DELETE FROM notifications');
    await db.pool.query(
      `INSERT INTO push_subscriptions (id, venue_id, kind, scope, locale, endpoint, endpoint_hash, p256dh, auth, expires_at)
       VALUES (UUID(), 'venue-1', 'guest', 'ord-4', 'es', 'https://fcm.googleapis.com/w', SHA2('https://fcm.googleapis.com/w', 256), 'p', 'a', NULL)`,
    );
    await publish(ready('ord-4'));
    await vi.waitFor(async () => expect(await smsRow()).toMatchObject({ status: 'skipped', last_error: 'push_sent' }));
  });

  it('tries again when an order is ready before its creation arrives', async () => {
    await publish(ready('ord-6'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await count('notifications')).toBe(0);
    await publish(created('ord-6', { customer_phone: '600000124' }));
    const smsCount = async () => {
      const [rows] = await db.pool.query<RowDataPacket[]>("SELECT id FROM notifications WHERE channel = 'sms'");
      return rows.length;
    };
    await vi.waitFor(async () => expect(await smsCount()).toBe(1), 10_000);
  }, 15_000);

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

  it('queues a receipt when the order is collected, only for an order with an email', async () => {
    const collected = (orderId: string) =>
      envelope('order.collected', 'ordering', { order_id: orderId, customer_id: null, total_cents: 1200 });
    await publish(created('ord-7', { customer_email: 'ana@example.test' }));
    await publish(created('ord-8'));
    await vi.waitFor(async () => expect(await count('order_tracking')).toBe(2), 10_000);
    const events = [collected('ord-8'), collected('ord-7')];
    for (const event of events) await publish(event);
    const handled = async () => {
      const [rows] = await db.pool.query<RowDataPacket[]>('SELECT 1 FROM inbox WHERE message_id IN (?)', [
        events.map((event) => event.id),
      ]);
      return rows.length;
    };
    await vi.waitFor(async () => expect(await handled()).toBe(2), 10_000);
    const [rows] = await db.pool.query<RowDataPacket[]>(
      "SELECT status, variables FROM notifications WHERE template = 'order_receipt'",
    );
    expect(rows).toEqual([
      { status: 'queued', variables: { orderId: 'ord-7', orderNumber: '45', total: '12,00\u00a0€' } },
    ]);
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

describe('alerts on the phones of staff', () => {
  const addPhone = (staffId: string) =>
    db.pool.query(
      `INSERT INTO push_subscriptions
         (id, venue_id, kind, scope, locale, endpoint, endpoint_hash, p256dh, auth, staff_id, staff_role)
       VALUES (UUID(), 'venue-1', 'staff', ?, 'es', 'https://fcm.googleapis.com/s', SHA2(?, 256), 'p', 'a', ?, 'owner')`,
      [staffId, staffId, staffId],
    );
  const audit = (action: string, staffId: string, data: Record<string, string> = {}) =>
    envelope('audit.entry', 'identity', {
      actor_kind: 'staff',
      actor_id: 'owner-1',
      action,
      entity: 'staff',
      entity_id: staffId,
      data,
      ip_hash: null,
      request_id: null,
    });
  const phones = async () => {
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT staff_id FROM push_subscriptions ORDER BY staff_id');
    return rows.map((row) => row['staff_id'] as string);
  };

  it.each([
    [
      envelope('stock.low', 'inventory', { stock_item_id: 'st-1', on_hand: '2', min_level: '5' }),
      { body: 'Poco stock: quedan 2 y el mínimo es 5', url: '/stock' },
    ],
    [
      envelope('print.failed', 'hardware', { job_id: 'j-1', printer_id: 'pr-1', error: 'timeout' }),
      { body: 'Una impresora no responde', url: '/ajustes/impresoras' },
    ],
    [
      envelope('customer.erasure_requested', 'customers', {
        customer_id: 'cus-9',
        request_id: 'req-1',
        due_at: '2027-01-20T23:30:00.000Z',
        order_ids: [],
      }),
      { body: 'Un cliente pide borrar sus datos. Plazo: 21/1/2027', url: '/clientes' },
    ],
    [
      envelope('reservation.created', 'booking', {
        reservation_id: 'res-1',
        party_size: 4,
        starts_at: '2027-01-20T20:00:00.000Z',
      }),
      { body: 'Reserva nueva: 20/1, 21:00, 4 personas', url: '/reservas' },
    ],
    [created('ord-9'), { body: 'Pedido nuevo #45', url: '/console' }],
  ])('pushes an event whose rule is on', async (event, expected) => {
    await addPhone('st-owner');
    const event_name = event.type as 'stock.low';
    await alerts.save({
      rules: [{ event: event_name, channel: 'push', threshold_min: 0, enabled: true }],
      quiet_hours: null,
    });
    await publish(event);
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(1));
    const payload = JSON.parse(sender.send.mock.calls[0]?.[1] as string) as object;
    expect(payload).toMatchObject({ title: 'Bar Praza', ...expected });
  });

  it('forgets the phones of who left, was turned off or changed role, and of nobody else', async () => {
    for (const staffId of ['gone', 'off', 'renamed', 'stays']) await addPhone(staffId);
    await publish(audit('staff.pin_set', 'stays'));
    await publish(audit('staff.updated', 'renamed', { changedFields: 'display_name' }));
    await publish(audit('staff.updated', 'off', { changedFields: 'role_id,is_active' }));
    await publish(audit('staff.removed', 'gone'));
    await vi.waitFor(async () => {
      expect(await phones()).toEqual(['renamed', 'stays']);
      expect(await count('inbox')).toBe(4);
    });
  });

  it('handles a burst of events with a pool of one connection', async () => {
    await addPhone('gone');
    await alerts.save({
      rules: [{ event: 'stock.low', channel: 'sound', threshold_min: 0, enabled: true }],
      quiet_hours: null,
    });
    await stopConsumer?.();
    stopConsumer = undefined;
    const events = [
      envelope('stock.low', 'inventory', { stock_item_id: 'st-burst', on_hand: '2', min_level: '5' }),
      created('ord-burst'),
      audit('staff.removed', 'gone'),
    ];
    for (const event of events) await publish(event);

    const pool = createPool({
      DB_HOST: String(process.env['BP_TEST_MYSQL_HOST']),
      DB_PORT: Number(process.env['BP_TEST_MYSQL_PORT']),
      DB_USER: 'root',
      DB_PASSWORD: String(process.env['BP_TEST_MYSQL_ROOT_PASSWORD']),
      DB_NAME: db.name,
      DB_CONNECTION_LIMIT: 1,
    });
    const consumer = await startConsumer(pool);
    try {
      await vi.waitFor(async () => {
        const [rows] = await db.pool.query<RowDataPacket[]>('SELECT message_id FROM inbox');
        expect(rows.map((row) => row['message_id'] as string).sort()).toEqual(events.map(({ id }) => id).sort());
      }, 10_000);
      const [alertRows] = await db.pool.query<RowDataPacket[]>(
        "SELECT id FROM outbox WHERE type = 'alert.raised' AND payload LIKE '%st-burst%'",
      );
      expect(alertRows).toHaveLength(1);
      expect(await phones()).toEqual([]);
    } finally {
      await pool.end();
      await consumer.stop();
    }
  });
});
