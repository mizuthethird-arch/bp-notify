import { createHash } from 'node:crypto';
import { runMigrations, withTransaction } from '@barpraza/service-kit';
import { startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPushService, type PushIdentity } from '../src/application/push.service.js';
import { defaultAllowedOrigins } from '../src/domain/push.js';
import { saveOrderTracking } from '../src/infrastructure/push.repository.js';
import type { PushSender } from '../src/ports/push.js';

let mysql: MysqlHandle;
let db: TestDatabase;
let now = new Date('2026-12-07T12:00:00.000Z');
const token = 'a'.repeat(32);
const hash = createHash('sha256').update(token).digest('hex');
const sender = { send: vi.fn() } satisfies PushSender;

const subscription = (n: number) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/device-${String(n)}`,
  keys: { p256dh: `p256dh-${String(n)}`, auth: `auth-${String(n)}` },
});

const asStaff = (userId: string, role = 'owner'): PushIdentity => ({
  staff: { userId, staffId: `member-${userId}`, role },
});

function service() {
  return createPushService({
    pool: db.pool,
    sender,
    venueId: 'venue-1',
    allowedOrigins: defaultAllowedOrigins('real'),
    now: () => now,
  });
}

async function track(orderId: string, customerId: string | null = null, number = 45) {
  const conn = await db.pool.getConnection();
  try {
    await saveOrderTracking(conn, {
      orderId,
      venueId: 'venue-1',
      orderNumber: number,
      customerId,
      trackingTokenHash: hash,
      pickupAt: new Date('2026-12-07T12:30:00.000Z'),
    });
  } finally {
    conn.release();
  }
}

async function count(table: string): Promise<number> {
  const [rows] = await db.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0]?.['n']);
}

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
  now = new Date('2026-12-07T12:00:00.000Z');
  sender.send.mockReset();
  sender.send.mockResolvedValue('sent');
  await db.pool.query('DELETE FROM push_subscriptions');
  await db.pool.query('DELETE FROM order_tracking');
});

describe('subscribe', () => {
  it('stores a guest subscription for one order and expires it 24 h after pickup', async () => {
    await track('ord-1');
    const created = await service().subscribe(
      { kind: 'guest', order_id: 'ord-1', tracking_token: token, locale: 'gl', subscription: subscription(1) },
      {},
    );
    expect(created.expires_at).toBe('2026-12-08T12:30:00.000Z');
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT kind, scope, locale, venue_id FROM push_subscriptions');
    expect(rows).toEqual([{ kind: 'guest', scope: 'ord-1', locale: 'gl', venue_id: 'venue-1' }]);
  });

  it('answers not_found for an unknown order and for a wrong token, with the same message', async () => {
    await track('ord-1');
    const wrongToken = service().subscribe(
      { kind: 'guest', order_id: 'ord-1', tracking_token: 'b'.repeat(32), locale: 'es', subscription: subscription(1) },
      {},
    );
    const unknownOrder = service().subscribe(
      { kind: 'guest', order_id: 'nope', tracking_token: token, locale: 'es', subscription: subscription(1) },
      {},
    );
    await expect(wrongToken).rejects.toMatchObject({ code: 'not_found', message: 'Order not found' });
    await expect(unknownOrder).rejects.toMatchObject({ code: 'not_found', message: 'Order not found' });
    expect(await count('push_subscriptions')).toBe(0);
  });

  it('refuses a guest whose order lost its token hash (erased)', async () => {
    const conn = await db.pool.getConnection();
    await saveOrderTracking(conn, {
      orderId: 'ord-9',
      venueId: 'venue-1',
      orderNumber: 9,
      customerId: null,
      trackingTokenHash: null,
      pickupAt: new Date('2026-12-07T12:30:00.000Z'),
    });
    conn.release();
    await expect(
      service().subscribe(
        { kind: 'guest', order_id: 'ord-9', tracking_token: token, locale: 'es', subscription: subscription(1) },
        {},
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses an endpoint that is not a known push service', async () => {
    await track('ord-1');
    await expect(
      service().subscribe(
        {
          kind: 'guest',
          order_id: 'ord-1',
          tracking_token: token,
          locale: 'es',
          subscription: { endpoint: 'http://169.254.169.254/x', keys: subscription(1).keys },
        },
        {},
      ),
    ).rejects.toMatchObject({ code: 'validation_error' });
    expect(await count('push_subscriptions')).toBe(0);
  });

  it('keeps one row when the same device subscribes twice and returns the same id', async () => {
    const first = await service().subscribe(
      { kind: 'customer', locale: 'es', subscription: subscription(1) },
      { customerId: 'cus-1' },
    );
    const second = await service().subscribe(
      { kind: 'customer', locale: 'gl', subscription: subscription(1) },
      { customerId: 'cus-1' },
    );
    expect(second.id).toBe(first.id);
    expect(await count('push_subscriptions')).toBe(1);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT locale, expires_at FROM push_subscriptions');
    expect(rows).toEqual([{ locale: 'gl', expires_at: null }]);
  });

  it('stores customer and staff devices without expiry, scoped to the signed-in person', async () => {
    await service().subscribe(
      { kind: 'customer', locale: 'es', subscription: subscription(1) },
      { customerId: 'cus-1' },
    );
    await service().subscribe({ kind: 'staff', locale: 'es', subscription: subscription(2) }, asStaff('staff-1'));
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT kind, scope FROM push_subscriptions ORDER BY kind');
    expect(rows).toEqual([
      { kind: 'customer', scope: 'cus-1' },
      { kind: 'staff', scope: 'staff-1' },
    ]);
  });

  it('refuses a customer or staff subscription without the signed-in identity', async () => {
    await expect(
      service().subscribe({ kind: 'customer', locale: 'es', subscription: subscription(1) }, {}),
    ).rejects.toMatchObject({ code: 'session_expired' });
    await expect(
      service().subscribe({ kind: 'staff', locale: 'es', subscription: subscription(1) }, {}),
    ).rejects.toMatchObject({ code: 'session_expired' });
  });
});

describe('unsubscribe', () => {
  it('deletes a subscription and answers not_found the second time', async () => {
    const created = await service().subscribe(
      { kind: 'staff', locale: 'es', subscription: subscription(1) },
      asStaff('s'),
    );
    await service().unsubscribe(created.id);
    expect(await count('push_subscriptions')).toBe(0);
    await expect(service().unsubscribe(created.id)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('notifyReady', () => {
  async function seed() {
    await track('ord-1', 'cus-1', 45);
    const guest = await service().subscribe(
      { kind: 'guest', order_id: 'ord-1', tracking_token: token, locale: 'es', subscription: subscription(1) },
      {},
    );
    await service().subscribe(
      { kind: 'customer', locale: 'gl', subscription: subscription(2) },
      { customerId: 'cus-1' },
    );
    await service().subscribe(
      { kind: 'customer', locale: 'es', subscription: subscription(3) },
      { customerId: 'cus-other' },
    );
    await service().subscribe({ kind: 'staff', locale: 'es', subscription: subscription(4) }, asStaff('staff-1'));
    return guest;
  }

  it('pushes to the guest of the order and to the customer who placed it, in their language', async () => {
    await seed();
    const result = await service().notifyReady('ord-1');
    expect(result).toEqual({ sent: 2, removed: 0 });
    const calls = sender.send.mock.calls.map(([target, payload]) => [target.endpoint, JSON.parse(payload).body]);
    expect(calls).toEqual([
      [subscription(1).endpoint, 'Tu pedido #45 está listo'],
      [subscription(2).endpoint, 'O teu pedido #45 está listo'],
    ]);
  });

  it('skips a guest subscription 24 h after pickup', async () => {
    await seed();
    now = new Date('2026-12-08T12:31:00.000Z');
    const result = await service().notifyReady('ord-1');
    expect(result.sent).toBe(1);
    expect(sender.send.mock.calls.map(([target]) => target.endpoint)).toEqual([subscription(2).endpoint]);
  });

  it('removes a subscription the push service reports gone and keeps sending to the others', async () => {
    await seed();
    sender.send.mockResolvedValueOnce('gone');
    const result = await service().notifyReady('ord-1');
    expect(result).toEqual({ sent: 1, removed: 1 });
    expect(await count('push_subscriptions')).toBe(3);
  });

  it('keeps the subscription and goes on when one send fails', async () => {
    await seed();
    sender.send.mockRejectedValueOnce(new Error('push_500'));
    const result = await service().notifyReady('ord-1');
    expect(result).toEqual({ sent: 1, removed: 0 });
    expect(await count('push_subscriptions')).toBe(4);
  });

  it('does nothing for an order notify never saw', async () => {
    expect(await service().notifyReady('missing')).toEqual({ sent: 0, removed: 0 });
    expect(sender.send).not.toHaveBeenCalled();
  });
});

describe('purge', () => {
  it('deletes expired guest subscriptions and old order tracking rows', async () => {
    await track('ord-1');
    await service().subscribe(
      { kind: 'guest', order_id: 'ord-1', tracking_token: token, locale: 'es', subscription: subscription(1) },
      {},
    );
    await service().subscribe({ kind: 'staff', locale: 'es', subscription: subscription(2) }, asStaff('s'));
    now = new Date('2026-12-09T00:00:00.000Z');
    await service().purge(90);
    expect(await count('push_subscriptions')).toBe(1);
    expect(await count('order_tracking')).toBe(1);
    await db.pool.query("UPDATE order_tracking SET created_at = '2020-01-01'");
    await service().purge(90);
    expect(await count('order_tracking')).toBe(0);
  });
});

describe('retry worker', () => {
  it('purges expired push subscriptions on every tick', async () => {
    const { createRetryWorker } = await import('../src/application/retry.worker.js');
    await track('ord-1');
    await service().subscribe(
      { kind: 'guest', order_id: 'ord-1', tracking_token: token, locale: 'es', subscription: subscription(1) },
      {},
    );
    now = new Date('2026-12-09T00:00:00.000Z');
    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: { prepareEvent: vi.fn(), deliverAfterCommit: vi.fn() },
      pollMs: 1000,
      contactRetentionDays: 90,
      pushService: service(),
      onError: vi.fn(),
    });
    await worker.runTick();
    expect(await count('push_subscriptions')).toBe(0);
  });
});

describe('notifyStaff', () => {
  const device = (n: number, identity: PushIdentity, locale: 'es' | 'gl' = 'es') =>
    service().subscribe({ kind: 'staff', locale, subscription: subscription(n) }, identity);
  const stockLow = { event: 'stock.low', stockItemId: 'st-1', onHand: '2', minLevel: '5' } as const;
  const endpoints = () => sender.send.mock.calls.map(([target]) => (target as { endpoint: string }).endpoint);

  it('reaches every phone of the roles, each in its language', async () => {
    await device(1, asStaff('ana'));
    await device(2, asStaff('ana'), 'gl');
    await device(3, asStaff('pablo', 'kitchen'));
    expect(await service().notifyStaff(['owner'], stockLow)).toEqual({ sent: 2, removed: 0 });
    const bodies = sender.send.mock.calls.map(([, payload]) => JSON.parse(payload as string) as { body: string });
    expect(bodies.map(({ body }) => body)).toEqual([
      'Poco stock: quedan 2 y el mínimo es 5',
      'Pouco stock: quedan 2 e o mínimo é 5',
    ]);
  });

  it('follows the new role when the person subscribes again', async () => {
    await device(1, asStaff('ana'));
    await device(1, asStaff('ana', 'floor'));
    expect(await service().notifyStaff(['owner'], stockLow)).toEqual({ sent: 0, removed: 0 });
    expect(await service().notifyStaff(['floor'], stockLow)).toEqual({ sent: 1, removed: 0 });
  });

  it('drops a phone the push service forgot and goes on after an error', async () => {
    await device(1, asStaff('ana'));
    await device(2, asStaff('eva'));
    sender.send.mockResolvedValueOnce('gone');
    expect(await service().notifyStaff(['owner'], stockLow)).toEqual({ sent: 1, removed: 1 });
    expect(await count('push_subscriptions')).toBe(1);
  });

  it('forgets the phones of one person', async () => {
    await device(1, asStaff('ana'));
    await device(2, asStaff('eva'));
    await withTransaction(db.pool, (tx) => service().forgetStaff('member-ana', tx));
    await service().notifyStaff(['owner'], stockLow);
    expect(endpoints()).toEqual(['https://fcm.googleapis.com/fcm/send/device-2']);
  });

  it('keeps the phones of a person when the transaction that forgets them rolls back', async () => {
    await device(1, asStaff('ana'));
    const failed = withTransaction(db.pool, async (tx) => {
      await service().forgetStaff('member-ana', tx);
      const [rows] = await tx.query<RowDataPacket[]>('SELECT id FROM push_subscriptions');
      expect(rows).toEqual([]);
      throw new Error('handler failed');
    });
    await expect(failed).rejects.toThrow('handler failed');
    expect(await count('push_subscriptions')).toBe(1);
  });
});
