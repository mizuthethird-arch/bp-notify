import { randomUUID } from 'node:crypto';
import {
  createAuth,
  createLogger,
  runMigrations,
  withTransaction,
  type Broker,
  type DbPool,
} from '@barpraza/service-kit';
import {
  checkPermissionMatrix,
  expectMatchesOpenApi,
  routesMissingFromContract,
  startMysql,
  startTestJwks,
  type MysqlHandle,
  type TestDatabase,
  type TestJwks,
} from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { webhookDeps } from './helpers/webhook-deps.js';
import { createAlertService, type AlertService } from '../src/application/alerts.service.js';
import { createRetryWorker } from '../src/application/retry.worker.js';
import { DEFAULT_ALERT_RULES, type AlertRulesInput, type StaffAlert } from '../src/domain/alerts.js';
import { createNotifyService } from '../src/application/notify.service.js';
import { markLateAlerted } from '../src/infrastructure/alerts.repository.js';
import { saveOrderTracking } from '../src/infrastructure/push.repository.js';

const VENUE = 'venue-1';
const ORIGIN = 'https://bp.localhost';
const push = { notifyStaff: vi.fn() };
const NOW = new Date('2026-12-20T12:00:00.000Z');
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;

let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let app: ReturnType<typeof buildApp>;
let alerts: AlertService;
let now = NOW;

interface Rule {
  event: string;
  channel: string;
}

const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

async function track(orderId: string, createdMinutesAgo: number, number = 7) {
  const conn = await db.pool.getConnection();
  await saveOrderTracking(conn, {
    orderId,
    venueId: VENUE,
    orderNumber: number,
    customerId: null,
    trackingTokenHash: null,
    pickupAt: NOW,
  });
  conn.release();
  await db.pool.query('UPDATE order_tracking SET created_at = ? WHERE order_id = ?', [
    minutesAgo(createdMinutesAgo),
    orderId,
  ]);
}

async function raised(): Promise<Array<{ type: string; venue_id: string; data: Record<string, unknown> }>> {
  const [rows] = await db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'alert.raised'");
  return rows.map((row) => (typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload']));
}

const statusEvent = (orderId: string, to: string) => ({
  id: randomUUID(),
  type: 'order.status_changed' as const,
  occurred_at: NOW.toISOString(),
  producer: 'ordering' as const,
  venue_id: VENUE,
  data: { order_id: orderId, from: 'new', to, actor_kind: 'staff' },
});

async function applyEvent(event: Parameters<ReturnType<typeof createNotifyService>['prepareEvent']>[0]) {
  const service = createNotifyService({
    pool: db.pool,
    mailSender: { send: () => Promise.resolve({ providerId: 'x' }) },
    venueId: VENUE,
  });
  const conn = await db.pool.getConnection();
  await service.prepareEvent(event, conn);
  conn.release();
}

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase();
  await runMigrations(db.pool, 'migrations');
  jwks = await startTestJwks();
  const auth = createAuth({
    jwksUrl: `${jwks.url}/jwks`,
    issuer: jwks.issuer,
    staffCookie: 'bp_staff',
    customerCookie: 'bp_customer',
  });
  alerts = createAlertService({ pool: db.pool, venueId: VENUE, push, now: () => now });
  app = buildApp(
    'bp-notify',
    db.pool,
    createLogger('silent'),
    broker,
    undefined,
    { service: alerts, auth, allowedOrigins: [ORIGIN], csrfCookie: 'bp_csrf' },
    {
      service: { send: () => Promise.resolve(null) },
      reviews: { send: () => Promise.resolve('no_consent') },
      direct: { send: () => Promise.resolve('invalid') },
      auth,
    },
    webhookDeps,
  );
});

afterAll(async () => {
  await jwks?.close();
  await db?.drop();
  await mysql?.stop();
});

beforeEach(async () => {
  now = NOW;
  push.notifyStaff.mockReset();
  await db.pool.query('DELETE FROM alert_quiet_hours');
  await db.pool.query('DELETE FROM order_tracking');
  await db.pool.query('DELETE FROM outbox');
  await db.pool.query('DELETE FROM staff_alert_rules');
});

describe('GET /api/v1/alert-rules', () => {
  const owner = () => jwks.signStaffToken({ role: 'owner', perms: ['orders.view'] });

  it('seeds and returns the default rules of the venue', async () => {
    const res = await request(app)
      .get('/api/v1/alert-rules')
      .set('Cookie', `bp_staff=${await owner()}`);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'notify', 'getAlertRules');
    expect(res.body.rules).toHaveLength(11);
    expect(res.body.quiet_hours).toBeNull();
    const late = res.body.rules.find((rule: Rule) => rule.event === 'order.late' && rule.channel === 'sound');
    expect(late).toMatchObject({ channel: 'sound', threshold_min: 10, enabled: true });
    expect(late.roles).toEqual(['owner', 'floor', 'kitchen']);
    const stock = res.body.rules.find((rule: Rule) => rule.event === 'stock.low' && rule.channel === 'push');
    expect(stock).toMatchObject({ channel: 'push', enabled: false });
  });

  it('keeps the same rules on every read', async () => {
    const cookie = `bp_staff=${await owner()}`;
    const first = await request(app).get('/api/v1/alert-rules').set('Cookie', cookie);
    const second = await request(app).get('/api/v1/alert-rules').set('Cookie', cookie);
    expect(second.body).toEqual(first.body);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM staff_alert_rules');
    expect(rows[0]?.['n']).toBe(11);
  });

  it('registers no route the contract does not declare', () => {
    expect(routesMissingFromContract(app, 'notify').filter((route) => route !== 'GET /v1/ping')).toEqual([]);
  });

  it('refuses every caller the contract does not allow', async () => {
    expect(await checkPermissionMatrix(app, 'notify', jwks)).toEqual([]);
  });
});

describe('PUT /api/v1/alert-rules', () => {
  const rule = (event: string, channel: string, enabled: boolean, threshold_min = 0) => ({
    event,
    channel,
    enabled,
    threshold_min,
  });
  const stockPush = rule('stock.low', 'push', true);

  async function put(body: object, perms = ['settings.manage'], csrf = 'token') {
    const cookie = await jwks.signStaffToken({ role: 'owner', perms });
    return request(app)
      .put('/api/v1/alert-rules')
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', csrf)
      .set('Cookie', `bp_staff=${cookie}; bp_csrf=token`)
      .send(body);
  }

  it('changes the rules it names, keeps the others and saves the quiet hours', async () => {
    const quiet_hours = { from: '23:30', to: '08:00' };
    const res = await put({ rules: [stockPush, rule('order.late', 'sound', true, 5)], quiet_hours });
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'notify', 'putAlertRules');
    expect(res.body.quiet_hours).toEqual(quiet_hours);
    expect(res.body.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...stockPush, roles: ['owner'] }),
        expect.objectContaining(rule('order.late', 'sound', true, 5)),
        expect.objectContaining(rule('order.created', 'sound', true)),
      ]),
    );
    const moved = await put({ rules: [stockPush], quiet_hours: { from: '00:00', to: '07:00' } });
    expect(moved.body.quiet_hours).toEqual({ from: '00:00', to: '07:00' });
    const cleared = await put({ rules: [stockPush], quiet_hours: null });
    expect(cleared.body.quiet_hours).toBeNull();
  });

  it.each([
    ['an unknown event', { rules: [rule('order.lost', 'push', true)], quiet_hours: null }],
    ['an unknown channel', { rules: [rule('stock.low', 'sms', true)], quiet_hours: null }],
    ['the same rule twice', { rules: [stockPush, stockPush], quiet_hours: null }],
    ['a late order under a minute', { rules: [rule('order.late', 'push', true)], quiet_hours: null }],
    ['a threshold on another event', { rules: [rule('stock.low', 'push', true, 5)], quiet_hours: null }],
    ['a threshold over two hours', { rules: [rule('order.late', 'push', true, 121)], quiet_hours: null }],
    ['no rules', { rules: [], quiet_hours: null }],
    ['a wrong hour', { rules: [stockPush], quiet_hours: { from: '24:00', to: '08:00' } }],
    ['roles, which cannot change', { rules: [{ ...stockPush, roles: ['kitchen'] }], quiet_hours: null }],
  ])('refuses %s', async (_name, body) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('refuses a person who cannot change the settings, and a request without the CSRF token', async () => {
    expect((await put({ rules: [stockPush], quiet_hours: null }, ['orders.view'])).status).toBe(403);
    const forged = await put({ rules: [stockPush], quiet_hours: null }, ['settings.manage'], 'other');
    expect([forged.status, forged.body.error.code]).toEqual([403, 'csrf']);
  });
});

describe('alerts of staff', () => {
  const stockLow = { event: 'stock.low', stockItemId: 'st-1', onHand: '2', minLevel: '5' } as const;

  async function turnOn(event: string, channel: string, quiet: { from: string; to: string } | null = null) {
    const threshold_min = event === 'order.late' ? 5 : 0;
    const rule = { event, channel, threshold_min, enabled: true } as AlertRulesInput['rules'][number];
    await alerts.save({ rules: [rule], quiet_hours: quiet });
  }

  async function sound(alert: StaffAlert) {
    const conn = await db.pool.getConnection();
    await alerts.sound(alert, conn);
    conn.release();
    return (await raised()).map((event) => event.data);
  }

  it('pushes to the owner only when the rule is on', async () => {
    await alerts.push(stockLow);
    expect(push.notifyStaff).not.toHaveBeenCalled();
    await turnOn('stock.low', 'push');
    await alerts.push(stockLow);
    expect(push.notifyStaff).toHaveBeenCalledExactlyOnceWith(['owner'], stockLow);
  });

  it.each([
    ['23:30', '08:00', '2026-12-20T22:29:00Z', 1],
    ['23:30', '08:00', '2026-12-20T22:30:00Z', 0],
    ['23:30', '08:00', '2026-12-20T06:59:00Z', 0],
    ['23:30', '08:00', '2026-12-20T07:00:00Z', 1],
    ['14:00', '16:00', '2026-07-20T12:30:00Z', 0],
    ['14:00', '16:00', '2026-07-20T14:00:00Z', 1],
    ['14:00', '14:00', '2026-07-20T12:00:00Z', 1],
  ])('with quiet hours %s to %s in Madrid, at %s it sends %i', async (from, to, at, sent) => {
    await turnOn('stock.low', 'push', { from, to });
    now = new Date(at);
    await alerts.push(stockLow);
    expect(push.notifyStaff).toHaveBeenCalledTimes(sent);
  });

  it('sounds on the consoles for a printer that fails', async () => {
    expect(await sound({ event: 'print.failed', printerId: 'pr-1' })).toEqual([
      { kind: 'print_failed', roles: ['owner', 'floor', 'kitchen'] },
    ]);
  });

  it('sounds for low stock and for a data request only when their rules are on', async () => {
    const request = { event: 'customer.erasure_requested', requestId: 'r', dueAt: NOW.toISOString() } as const;
    expect(await sound(stockLow)).toEqual([]);
    await turnOn('stock.low', 'sound');
    expect(await sound(stockLow)).toEqual([{ kind: 'low_stock', roles: ['owner'], stock_item_id: 'st-1' }]);
    await db.pool.query('DELETE FROM outbox');
    await turnOn('customer.erasure_requested', 'sound');
    expect(await sound(request)).toEqual([{ kind: 'data_request', roles: ['owner'] }]);
  });

  describe('inside the transaction of the event', () => {
    const poolUsed = () => Promise.reject(new Error('the pool was used'));
    const noPool = { query: poolUsed, execute: poolUsed, getConnection: poolUsed } as unknown as DbPool;
    const onlyTx = createAlertService({ pool: noPool, venueId: VENUE, push });
    const printFailed = { event: 'print.failed', printerId: 'pr-1' } as const;

    const storeRule = (tx: PoolConnection, event: string, roles: string[], enabled: boolean, venueId = VENUE) =>
      tx.query(
        `INSERT INTO staff_alert_rules (id, venue_id, event, channel, threshold_min, roles, enabled)
         VALUES (UUID(), ?, ?, 'sound', 0, ?, ?)`,
        [venueId, event, JSON.stringify(roles), enabled],
      );

    it('uses the default rules of a venue without rules and stores none', async () => {
      await withTransaction(db.pool, async (tx) => {
        await onlyTx.sound(printFailed, tx);
        await onlyTx.sound(stockLow, tx);
      });
      expect((await raised()).map((event) => event.data)).toEqual([
        { kind: 'print_failed', roles: ['owner', 'floor', 'kitchen'] },
      ]);
      const [rows] = await db.pool.query<RowDataPacket[]>('SELECT id FROM staff_alert_rules');
      expect(rows).toEqual([]);
    });

    it('prefers a stored rule, read in the same transaction, to the default one', async () => {
      await withTransaction(db.pool, async (tx) => {
        await storeRule(tx, 'stock.low', ['kitchen'], true);
        await onlyTx.sound(stockLow, tx);
      });
      expect((await raised()).map((event) => event.data)).toEqual([
        { kind: 'low_stock', roles: ['kitchen'], stock_item_id: 'st-1' },
      ]);
    });

    it('raises nothing when the stored rule is off', async () => {
      await withTransaction(db.pool, async (tx) => {
        await storeRule(tx, 'print.failed', ['owner'], false);
        await onlyTx.sound(printFailed, tx);
      });
      expect(await raised()).toEqual([]);
    });

    it('ignores the stored rule of another venue', async () => {
      await withTransaction(db.pool, async (tx) => {
        await storeRule(tx, 'print.failed', ['owner'], false, 'venue-2');
        await onlyTx.sound(printFailed, tx);
      });
      expect(await raised()).toHaveLength(1);
    });
  });

  it('raises nothing for a new order, which the console already hears', async () => {
    expect(await sound({ event: 'order.created', orderId: 'o', number: 1 })).toEqual([]);
  });

  it('pushes a late order once, with its own threshold', async () => {
    await turnOn('order.late', 'push');
    await track('ord-1', 6, 45);
    await alerts.raiseLateOrders();
    await Promise.all([alerts.raiseLateOrders(), alerts.raiseLateOrders()]);
    expect(await raised()).toHaveLength(0);
    expect(push.notifyStaff).toHaveBeenCalledExactlyOnceWith(['owner'], {
      event: 'order.late',
      orderId: 'ord-1',
      number: 45,
      minutes: 6,
    });
  });

  it('pushes a late order once when two workers see it together', async () => {
    await turnOn('order.late', 'push');
    await track('ord-1', 6);
    await Promise.all([alerts.raiseLateOrders(), alerts.raiseLateOrders()]);
    expect(push.notifyStaff).toHaveBeenCalledTimes(1);
  });
});

describe('late orders', () => {
  it('raises one alert for a new order older than the threshold', async () => {
    await track('ord-1', 11, 45);
    await alerts.raiseLateOrders();
    const events = await raised();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'alert.raised',
      venue_id: VENUE,
      data: { kind: 'late_order', order_id: 'ord-1', number: 45, minutes: 11, roles: ['owner', 'floor', 'kitchen'] },
    });
  });

  it('does not repeat the alert for the same order', async () => {
    await track('ord-1', 15);
    await alerts.raiseLateOrders();
    await alerts.raiseLateOrders();
    expect(await raised()).toHaveLength(1);
  });

  it('raises one alert per late order', async () => {
    await track('ord-1', 12);
    await track('ord-2', 30);
    await alerts.raiseLateOrders();
    expect(await raised()).toHaveLength(2);
  });

  it('ignores an order younger than the threshold', async () => {
    await track('ord-1', 9);
    await alerts.raiseLateOrders();
    expect(await raised()).toHaveLength(0);
  });

  it.each(['preparing', 'ready', 'collected'])('ignores an order that moved on to %s', async (to) => {
    await track('ord-1', 20);
    await applyEvent(statusEvent('ord-1', to));
    await alerts.raiseLateOrders();
    expect(await raised()).toHaveLength(0);
  });

  it('ignores a cancelled order', async () => {
    await track('ord-1', 20);
    await applyEvent({
      id: randomUUID(),
      type: 'order.cancelled',
      occurred_at: NOW.toISOString(),
      producer: 'ordering',
      venue_id: VENUE,
      data: { order_id: 'ord-1', reason: null, cancelled_by: null },
    });
    await alerts.raiseLateOrders();
    expect(await raised()).toHaveLength(0);
  });

  it('ignores a collected order', async () => {
    await track('ord-1', 20);
    await applyEvent({
      id: randomUUID(),
      type: 'order.collected',
      occurred_at: NOW.toISOString(),
      producer: 'ordering',
      venue_id: VENUE,
      data: { order_id: 'ord-1', customer_id: null, total_cents: 100 },
    });
    await alerts.raiseLateOrders();
    expect(await raised()).toHaveLength(0);
  });

  it('raises nothing when the rule is off', async () => {
    await alerts.settings();
    await db.pool.query("UPDATE staff_alert_rules SET enabled = 0 WHERE event = 'order.late'");
    await track('ord-1', 20);
    await alerts.raiseLateOrders();
    expect(await raised()).toHaveLength(0);
  });

  it('raises one alert when two workers run at the same time', async () => {
    await track('ord-1', 20);
    await Promise.all([alerts.raiseLateOrders(), alerts.raiseLateOrders()]);
    expect(await raised()).toHaveLength(1);
  });

  it('creates the default rules again after a deadlock, and fails on any other error', async () => {
    const real = db.pool.query.bind(db.pool);
    const failInsertsWith = (error: Error) => {
      const spy = vi.spyOn(db.pool, 'query');
      spy.mockImplementation(((sql: string, values: unknown[]) => {
        if (!sql.includes('INSERT IGNORE INTO staff_alert_rules')) return real(sql, values);
        spy.mockRestore();
        return Promise.reject(error);
      }) as never);
    };
    failInsertsWith(Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK' }));
    expect((await alerts.settings()).rules).toHaveLength(DEFAULT_ALERT_RULES.length);
    await db.pool.query('DELETE FROM staff_alert_rules');
    failInsertsWith(new Error('no connection'));
    await expect(alerts.settings()).rejects.toThrow('no connection');
  });

  it('counts the minutes from the clock when no time is given', async () => {
    await track('ord-1', 0);
    await db.pool.query('UPDATE order_tracking SET created_at = ?', [new Date(Date.now() - 11 * 60_000)]);
    const live = createAlertService({ pool: db.pool, venueId: VENUE, push });
    expect(await live.raiseLateOrders()).toBe(1);
  });

  it('uses the threshold of the rule', async () => {
    await alerts.settings();
    await db.pool.query("UPDATE staff_alert_rules SET threshold_min = 3 WHERE event = 'order.late'");
    await track('ord-1', 4);
    await alerts.raiseLateOrders();
    expect(await raised()).toHaveLength(1);
  });

  it('does not alert an order of another venue', async () => {
    await track('ord-1', 20);
    await db.pool.query("UPDATE order_tracking SET venue_id = 'other'");
    await alerts.raiseLateOrders();
    expect(await raised()).toHaveLength(0);
  });
});

describe('alert guards', () => {
  it('marks an order as alerted only once', async () => {
    await track('ord-1', 20);
    const conn = await db.pool.getConnection();
    expect(await markLateAlerted(conn, 'ord-1', NOW, 'sound')).toBe(true);
    expect(await markLateAlerted(conn, 'ord-1', NOW, 'sound')).toBe(false);
    conn.release();
  });

  it('runs from the worker tick', async () => {
    await track('ord-1', 20);
    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: createNotifyService({
        pool: db.pool,
        mailSender: { send: () => Promise.resolve({ providerId: 'x' }) },
        venueId: VENUE,
      }),
      pollMs: 1000,
      contactRetentionDays: 90,
      alertService: alerts,
      onError: () => undefined,
    });
    await worker.runTick();
    expect(await raised()).toHaveLength(1);
  });
});
