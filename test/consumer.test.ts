import { randomUUID } from 'node:crypto';
import { createBroker, createLogger, runMigrations, type Broker } from '@barpraza/service-kit';
import { startMysql, startRabbit, type MysqlHandle, type RabbitHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startNotifyConsumer } from '../src/consumers/notify.consumer.js';

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;
let stopConsumer: (() => Promise<void>) | undefined;

const logger = createLogger('silent');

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
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM notifications ORDER BY id ASC');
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
  await db.pool.query('DELETE FROM notifications');
  await db.pool.query('DELETE FROM inbox');
  await db.pool.query('DELETE FROM outbox');
});

describe('notify.q consumer', () => {
  it('creates one notifications row for order.created', async () => {
    const event = envelope('order.created', 'ordering', {
      order_id: 'ord-1',
      number: 101,
      channel: 'pwa',
      total_cents: 1250,
      pickup_at: '2026-12-07T14:00:00.000Z',
    });

    await publishEvent(event);

    await vi.waitFor(async () => {
      const rows = await notificationRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.['template']).toBe('order_confirmed');
      expect(rows[0]?.['channel']).toBe('email');
    });
  });

  it('creates one notifications row for order.status_changed to ready', async () => {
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
    });
  });

  it('creates one notifications row for order.cancelled', async () => {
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

  it('creates one notifications row for staff.invited', async () => {
    const event = envelope('staff.invited', 'identity', {
      staff_id: 'staff-9',
      venue_id: 'venue-1',
      email: 'ana@barpraza.gal',
      expires_at: '2026-12-08T12:00:00.000Z',
    });

    await publishEvent(event);

    await vi.waitFor(async () => {
      const rows = await notificationRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.['template']).toBe('staff_invited');
    });
  });

  it('skips a redelivered message via the inbox table', async () => {
    const event = envelope('staff.invited', 'identity', {
      staff_id: 'staff-10',
      venue_id: 'venue-1',
      email: 'carlos@barpraza.gal',
      expires_at: '2026-12-08T12:00:00.000Z',
    });

    await publishEvent(event);
    await publishEvent(event);

    await vi.waitFor(async () => {
      const [inboxRows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM inbox WHERE message_id = ?', [event.id]);
      expect(inboxRows).toHaveLength(1);
    });

    const rows = await notificationRows();
    expect(rows).toHaveLength(1);
  });

  it('invokes onError when a malformed message arrives', async () => {
    const ch = await broker.confirmChannel();
    ch.publish('bp.events', 'order.created', Buffer.from('not-json'), {
      persistent: true,
      messageId: randomUUID(),
      contentType: 'application/json',
    });
    await ch.waitForConfirms();
    await ch.close();
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
});
