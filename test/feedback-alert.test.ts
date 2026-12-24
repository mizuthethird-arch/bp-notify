import { randomUUID } from 'node:crypto';
import {
  consume,
  createBroker,
  runMigrations,
  withTransaction,
  type Broker,
  type Consumer,
} from '@barpraza/service-kit';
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
import { createNotifyService } from '../src/application/notify.service.js';
import { NOTIFY_BINDINGS } from '../src/consumers/notify.consumer.js';

const VENUE = 'venue-1';

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;
let consumer: Consumer;
let service: ReturnType<typeof createNotifyService>;
const onError = vi.fn();

const received = (orderId: string, rating: number) => ({
  id: randomUUID(),
  type: 'feedback.received',
  occurred_at: '2026-12-21T12:00:00.000Z',
  producer: 'growth',
  venue_id: VENUE,
  data: { feedback_id: randomUUID(), order_id: orderId, number: 44, rating },
});

async function raised(): Promise<Array<{ venue_id: string; data: Record<string, unknown> }>> {
  const [rows] = await db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'alert.raised'");
  return rows.map((row) => (typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload']));
}

async function publish(event: { id: string; type: string }): Promise<void> {
  expectEventMatches(event, event.type);
  const channel = await broker.confirmChannel();
  channel.publish('bp.events', event.type, Buffer.from(JSON.stringify(event)), {
    persistent: true,
    messageId: event.id,
    contentType: 'application/json',
  });
  await channel.waitForConfirms();
  await channel.close();
}

beforeAll(async () => {
  mysql = await startMysql();
  rabbit = await startRabbit();
  db = await mysql.createDatabase();
  await runMigrations(db.pool, 'migrations');
  service = createNotifyService({
    pool: db.pool,
    mailSender: { send: () => Promise.resolve({ providerId: 'x' }) },
    venueId: VENUE,
  });
  broker = createBroker(rabbit.url, { declareExchanges: true });
  consumer = await consume({
    broker,
    pool: db.pool,
    queue: 'notify.test.feedback',
    bindings: ['feedback.received'],
    handler: async (event, tx) => {
      await service.prepareEvent(event, tx);
    },
    onError,
  });
});

afterAll(async () => {
  await consumer?.stop();
  await broker?.close();
  await db?.drop();
  await rabbit?.stop();
  await mysql?.stop();
});

beforeEach(async () => {
  await db.pool.query('DELETE FROM outbox');
});

describe('low rating alert', () => {
  it('listens to feedback.received', () => {
    expect(NOTIFY_BINDINGS).toContain('feedback.received');
  });

  it.each([1, 2])('tells the owner about a rating of %i', async (rating) => {
    const job = await withTransaction(db.pool, (tx) => service.prepareEvent(received('ord-1', rating) as never, tx));
    expect(job).toBeNull();
    const alerts = await raised();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.venue_id).toBe(VENUE);
    expect(alerts[0]?.data).toEqual({ kind: 'low_rating', roles: ['owner'], order_id: 'ord-1', number: 44, rating });
  });

  it.each([3, 4, 5])('raises nothing for a rating of %i', async (rating) => {
    await withTransaction(db.pool, (tx) => service.prepareEvent(received('ord-1', rating) as never, tx));
    expect(await raised()).toEqual([]);
  });

  it('raises one alert when the event is delivered twice', async () => {
    const event = received('ord-twice', 1);
    await publish(event);
    await publish(event);
    await publish(received('ord-last', 1));
    const orders = async () => (await raised()).map((alert) => alert.data['order_id']);
    await vi.waitFor(async () => expect(await orders()).toContain('ord-last'), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await orders()).sort()).toEqual(['ord-last', 'ord-twice']);
    expect(onError).not.toHaveBeenCalled();
  });
});
