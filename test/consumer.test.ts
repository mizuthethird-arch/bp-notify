import { randomUUID } from 'node:crypto';
import { createBroker, createLogger, runMigrations, type Broker } from '@barpraza/service-kit';
import {
  expectEventMatches,
  startMysql,
  startRabbit,
  type MysqlHandle,
  type RabbitHandle,
  type TestDatabase,
} from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTIFY_QUEUE, startNotifyConsumer } from '../src/consumers/notify.consumer.js';
import { trackOrder } from './helpers/track-order.js';

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;
let stopConsumer: (() => Promise<void>) | undefined;

const baseLogger = createLogger('silent');
const errorLogs: unknown[][] = [];
const logger = {
  ...baseLogger,
  error: vi.fn((...args: unknown[]) => {
    errorLogs.push(args);
  }),
} as unknown as ReturnType<typeof createLogger>;

function envelope<T extends Record<string, unknown>>(type: string, producer: string, data: T) {
  return {
    id: randomUUID(),
    type,
    occurred_at: new Date().toISOString(),
    producer,
    venue_id: 'venue-1',
    data,
  };
}

async function publishEvent(event: { id: string; type: string }) {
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

async function notificationRows(): Promise<RowDataPacket[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM notifications ORDER BY created_at ASC');
  return rows;
}

beforeAll(async () => {
  mysql = await startMysql();
  rabbit = await startRabbit();
  db = await mysql.createDatabase();
  await runMigrations(db.pool, 'migrations');
  broker = createBroker(rabbit.url, { declareExchanges: true });
  const consumer = await startNotifyConsumer({
    broker,
    pool: db.pool,
    logger,
    mailSender: {
      send: async () => ({ providerId: 'mock-msg-1' }),
    },
    venueId: 'venue-1',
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
  errorLogs.length = 0;
  await db.pool.query('DELETE FROM notifications');
  await db.pool.query('DELETE FROM order_contacts');
  await db.pool.query('DELETE FROM inbox');
  await db.pool.query('DELETE FROM outbox');
});

describe('notify.events consumer', () => {
  it('creates one notifications row for order.created with contact', async () => {
    const event = envelope('order.created', 'ordering', {
      order_id: 'ord-1',
      number: 101,
      channel: 'pwa',
      total_cents: 1250,
      pickup_at: '2026-12-07T14:00:00.000Z',
      customer_email: 'ana@barpraza.gal',
      customer_id: 'cust-1',
      locale: 'gl',
    });

    await publishEvent(event);

    await vi.waitFor(async () => {
      const rows = await notificationRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.['template']).toBe('order_confirmed');
      expect(rows[0]?.['locale']).toBe('gl');
      expect(rows[0]?.['channel']).toBe('email');
    });
  });

  it('takes an order sent to the kitchen with its ticket, and notifies nobody', async () => {
    errorLogs.length = 0;
    const event = envelope('order.items_sent', 'ordering', {
      order_id: 'ord-kitchen',
      item_ids: ['line-1'],
      station: 'kitchen',
      ticket: {
        number: '12',
        channel: 'table',
        table_label: '4',
        items: [{ id: 'line-1', name: 'Pulpo á feira', qty: 2, note: null }],
      },
    });

    await publishEvent(event);

    await vi.waitFor(async () => {
      const [rows] = await db.pool.query('SELECT message_id FROM inbox WHERE message_id = ?', [event.id]);
      expect(rows).toHaveLength(1);
    });
    expect(await notificationRows()).toHaveLength(0);
    expect(errorLogs).toEqual([]);
  });

  it('takes an order sent to the kitchen whose lines have modifiers, and notifies nobody', async () => {
    const event = envelope('order.items_sent', 'ordering', {
      order_id: 'ord-modifiers',
      item_ids: ['line-1'],
      station: 'kitchen',
      ticket: {
        number: '12',
        channel: 'table',
        table_label: '4',
        items: [{ id: 'line-1', name: 'Hamburguesa', qty: 1, note: null, modifiers: ['Muy hecha', 'Queso'] }],
      },
    });

    await publishEvent(event);

    await vi.waitFor(async () => {
      const [rows] = await db.pool.query('SELECT message_id FROM inbox WHERE message_id = ?', [event.id]);
      expect(rows).toHaveLength(1);
    });
    expect(await notificationRows()).toHaveLength(0);
    expect(errorLogs).toEqual([]);
  });

  it('creates one notifications row for order.created with a promotion', async () => {
    const event = envelope('order.created', 'ordering', {
      order_id: 'ord-promo',
      number: 102,
      channel: 'pwa',
      total_cents: 1050,
      pickup_at: '2026-12-07T14:00:00.000Z',
      customer_email: 'ana@barpraza.gal',
      customer_id: 'cust-1',
      locale: 'gl',
      promotion_id: 'promo-1',
      discount_cents: 200,
    });

    await publishEvent(event);

    await vi.waitFor(async () => {
      const rows = await notificationRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.['template']).toBe('order_confirmed');
    });
  });

  it('creates one notifications row for order.status_changed to ready using stored contact', async () => {
    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-2', 'venue-1', 'ready@barpraza.gal', null, 'gl')",
    );
    await trackOrder(db.pool, 'ord-2');
    const event = envelope('order.status_changed', 'ordering', {
      order_id: 'ord-2',
      from: 'preparing',
      to: 'ready',
      actor_kind: 'staff',
    });

    await publishEvent(event);

    await vi.waitFor(async () => {
      const rows = await notificationRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.['template']).toBe('order_ready');
      expect(rows[0]?.['locale']).toBe('gl');
    });
  });

  it('creates one notifications row for order.cancelled using stored contact', async () => {
    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-3', 'venue-1', 'cancel@barpraza.gal', null, 'es')",
    );
    await trackOrder(db.pool, 'ord-3');
    const event = envelope('order.cancelled', 'ordering', {
      order_id: 'ord-3',
      reason: 'out_of_stock',
      cancelled_by: 'staff-1',
    });

    await publishEvent(event);

    await vi.waitFor(async () => {
      const rows = await notificationRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.['template']).toBe('order_cancelled');
    });
  });

  it('creates one notifications row for customer.export_ready and skips redeliveries via inbox', async () => {
    const event = envelope('customer.export_ready', 'customers', {
      customer_id: 'cust-10',
      email: 'carlos@barpraza.gal',
      export_url: 'https://exports.barpraza.gal/tok-1',
      expires_at: '2026-12-08T12:00:00.000Z',
      locale: 'gl',
    });

    await publishEvent(event);
    await publishEvent(event);

    await vi.waitFor(async () => {
      const [inboxRows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM inbox WHERE message_id = ?', [event.id]);
      expect(inboxRows).toHaveLength(1);
    });

    const rows = await notificationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['template']).toBe('data_export');
  });

  it('invokes onError when a malformed message arrives and leaves no notification or inbox row', async () => {
    const msgId = randomUUID();
    const ch = await broker.confirmChannel();
    ch.publish('bp.events', 'order.created', Buffer.from('not-json'), {
      persistent: true,
      messageId: msgId,
      contentType: 'application/json',
    });
    await ch.waitForConfirms();
    await ch.close();

    await vi.waitFor(() => {
      expect(errorLogs.length).toBeGreaterThanOrEqual(1);
    });
    const [nRows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM notifications');
    const [iRows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM inbox WHERE message_id = ?', [msgId]);
    expect(nRows).toHaveLength(0);
    expect(iRows).toHaveLength(0);
  });

  it('logs only errorName and errorCode when DB error carries sql with customer email', async () => {
    const email = 'leak@example.com';
    const sqlErr = Object.assign(new Error('Data too long'), {
      name: 'MysqlError',
      code: 'ER_DATA_TOO_LONG',
      sql: `INSERT INTO order_contacts VALUES ('${email}')`,
    });
    const origGetConn = db.pool.getConnection.bind(db.pool);
    const spyPool = {
      ...db.pool,
      getConnection: async () => {
        const conn = await origGetConn();
        const origQuery = conn.query.bind(conn);
        conn.query = (async (sql: string, params?: unknown[]) => {
          if (typeof sql === 'string' && sql.includes('order_contacts')) throw sqlErr;
          return origQuery(sql, params);
        }) as typeof conn.query;
        return conn;
      },
    } as typeof db.pool;

    if (stopConsumer) {
      await stopConsumer();
      stopConsumer = undefined;
    }
    const c2 = await startNotifyConsumer({
      broker,
      pool: spyPool,
      logger,
      mailSender: { send: async () => ({ providerId: 'x' }) },
      venueId: 'venue-1',
    });
    try {
      await publishEvent(
        envelope('order.created', 'ordering', {
          order_id: 'ord-leak',
          number: 1,
          channel: 'pwa',
          total_cents: 100,
          pickup_at: '2026-12-07T14:00:00.000Z',
          customer_email: email,
          customer_id: null,
          locale: 'es',
        }),
      );
      await vi.waitFor(() => {
        expect(JSON.stringify(errorLogs)).toContain('MysqlError');
      });
      await vi.waitFor(async () => {
        const channel = await broker.confirmChannel();
        const { messageCount } = await channel.checkQueue(`${NOTIFY_QUEUE}.retry.1s`);
        await channel.close();
        expect(messageCount).toBe(1);
      });
      const serialized = JSON.stringify(errorLogs);
      expect(serialized).not.toContain(email);
      expect(serialized).toContain('MysqlError');
      expect(serialized).toContain('ER_DATA_TOO_LONG');
    } finally {
      await c2.stop();
    }
  });
});
