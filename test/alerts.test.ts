import { randomUUID } from 'node:crypto';
import { createAuth, createLogger, runMigrations, type Broker } from '@barpraza/service-kit';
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
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createAlertService } from '../src/application/alerts.service.js';
import { createRetryWorker } from '../src/application/retry.worker.js';
import { createNotifyService } from '../src/application/notify.service.js';
import { markLateAlerted } from '../src/infrastructure/alerts.repository.js';
import { saveOrderTracking } from '../src/infrastructure/push.repository.js';

const VENUE = 'venue-1';
const NOW = new Date('2026-12-20T12:00:00.000Z');
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;

let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let app: ReturnType<typeof buildApp>;
let alerts: ReturnType<typeof createAlertService>;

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
  alerts = createAlertService({ pool: db.pool, venueId: VENUE, now: () => NOW });
  app = buildApp(
    'bp-notify',
    db.pool,
    createLogger('silent'),
    broker,
    undefined,
    { service: alerts, auth },
    { service: { send: () => Promise.resolve(null) }, auth },
  );
});

afterAll(async () => {
  await jwks?.close();
  await db?.drop();
  await mysql?.stop();
});

beforeEach(async () => {
  await db.pool.query('DELETE FROM order_tracking');
  await db.pool.query('DELETE FROM outbox');
  await db.pool.query('DELETE FROM staff_alert_rules');
});

describe('GET /api/v1/alert-rules', () => {
  const owner = () => jwks.signStaffToken({ role: 'owner', perms: ['settings.manage'] });

  it('seeds and returns the default rules of the venue', async () => {
    const res = await request(app)
      .get('/api/v1/alert-rules')
      .set('Cookie', `bp_staff=${await owner()}`);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'notify', 'getAlertRules');
    expect(res.body.rules).toHaveLength(3);
    const late = res.body.rules.find((rule: { event: string }) => rule.event === 'order.late');
    expect(late).toMatchObject({ channel: 'sound', threshold_min: 10, enabled: true });
    expect(late.roles).toEqual(['owner', 'floor', 'kitchen']);
    const stock = res.body.rules.find((rule: { event: string }) => rule.event === 'stock.low');
    expect(stock).toMatchObject({ channel: 'push', enabled: false });
  });

  it('keeps the same rules on every read', async () => {
    const cookie = `bp_staff=${await owner()}`;
    const first = await request(app).get('/api/v1/alert-rules').set('Cookie', cookie);
    const second = await request(app).get('/api/v1/alert-rules').set('Cookie', cookie);
    expect(second.body).toEqual(first.body);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM staff_alert_rules');
    expect(rows[0]?.['n']).toBe(3);
  });

  it('registers no route the contract does not declare', () => {
    expect(routesMissingFromContract(app, 'notify').filter((route) => route !== 'GET /v1/ping')).toEqual([]);
  });

  it('refuses every caller the contract does not allow', async () => {
    expect(await checkPermissionMatrix(app, 'notify', jwks)).toEqual([]);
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
    await alerts.listRules();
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

  it('counts the minutes from the clock when no time is given', async () => {
    await track('ord-1', 0);
    await db.pool.query('UPDATE order_tracking SET created_at = ?', [new Date(Date.now() - 11 * 60_000)]);
    const live = createAlertService({ pool: db.pool, venueId: VENUE });
    expect(await live.raiseLateOrders()).toBe(1);
  });

  it('uses the threshold of the rule', async () => {
    await alerts.listRules();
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
    expect(await markLateAlerted(conn, 'ord-1', NOW)).toBe(true);
    expect(await markLateAlerted(conn, 'ord-1', NOW)).toBe(false);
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
