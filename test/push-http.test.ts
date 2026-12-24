import { createHash } from 'node:crypto';
import { createAuth, createLogger, runMigrations, type Broker } from '@barpraza/service-kit';
import {
  checkPermissionMatrix,
  routesMissingFromContract,
  startMysql,
  startTestJwks,
  type MysqlHandle,
  type TestDatabase,
  type TestJwks,
} from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { webhookDeps } from './helpers/webhook-deps.js';
import { createAlertService } from '../src/application/alerts.service.js';
import { createPushService } from '../src/application/push.service.js';
import { defaultAllowedOrigins } from '../src/domain/push.js';
import { saveOrderTracking } from '../src/infrastructure/push.repository.js';

const ORIGIN = 'https://bp.localhost';
const token = 'c'.repeat(32);
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const sender = { send: vi.fn().mockResolvedValue('sent') };

let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let app: ReturnType<typeof buildApp>;

const body = (kind: string, extra: Record<string, unknown> = {}) => ({
  kind,
  subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/dev-1', keys: { p256dh: 'p', auth: 'a' } },
  ...extra,
});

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
  const service = createPushService({
    pool: db.pool,
    sender,
    venueId: 'venue-1',
    allowedOrigins: defaultAllowedOrigins('real'),
  });
  app = buildApp(
    'bp-notify',
    db.pool,
    createLogger('silent'),
    broker,
    { service, auth, vapidPublicKey: 'BPublicKey', staffCookie: 'bp_staff', allowedOrigins: [ORIGIN] },
    {
      service: createAlertService({ pool: db.pool, venueId: 'venue-1', push: service }),
      auth,
      allowedOrigins: [ORIGIN],
      csrfCookie: 'bp_csrf',
    },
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
  await db.pool.query('DELETE FROM push_subscriptions');
  await db.pool.query('DELETE FROM order_tracking');
  const conn = await db.pool.getConnection();
  await saveOrderTracking(conn, {
    orderId: 'ord-1',
    venueId: 'venue-1',
    orderNumber: 45,
    customerId: null,
    trackingTokenHash: createHash('sha256').update(token).digest('hex'),
    pickupAt: new Date(Date.now() + 3_600_000),
  });
  conn.release();
});

describe('GET /api/v1/push/vapid-key', () => {
  it('answers the public key to anyone', async () => {
    const res = await request(app).get('/api/v1/push/vapid-key');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ public_key: 'BPublicKey' });
  });
});

describe('POST /api/v1/push/subscriptions', () => {
  it('subscribes a guest with the order token and needs no cookie or origin', async () => {
    const res = await request(app)
      .post('/api/v1/push/subscriptions')
      .send(body('guest', { order_id: 'ord-1', tracking_token: token }));
    expect(res.status).toBe(201);
    expect(res.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof res.body.expires_at).toBe('string');
  });

  it('answers 404 not_found for a wrong token', async () => {
    const res = await request(app)
      .post('/api/v1/push/subscriptions')
      .send(body('guest', { order_id: 'ord-1', tracking_token: 'd'.repeat(32) }));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('answers 400 validation_error for a bad body and for an endpoint outside the allow list', async () => {
    const bad = await request(app).post('/api/v1/push/subscriptions').send({ kind: 'guest' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('validation_error');
    const ssrf = await request(app)
      .post('/api/v1/push/subscriptions')
      .send({
        ...body('guest', { order_id: 'ord-1', tracking_token: token }),
        subscription: { endpoint: 'http://169.254.169.254/x', keys: { p256dh: 'p', auth: 'a' } },
      });
    expect(ssrf.status).toBe(400);
    expect(JSON.stringify(ssrf.body)).not.toContain('169.254');
  });

  it('subscribes a customer with the customer session and an allowed Origin', async () => {
    const customer = await jwks.signCustomerToken({ sub: 'cus-1' });
    const res = await request(app)
      .post('/api/v1/push/subscriptions')
      .set('Cookie', `bp_customer=${customer}`)
      .set('Origin', ORIGIN)
      .send(body('customer'));
    expect(res.status).toBe(201);
    expect(res.body.expires_at).toBeNull();
  });

  it('refuses a customer without a session (401) and with a foreign Origin (403)', async () => {
    const none = await request(app).post('/api/v1/push/subscriptions').set('Origin', ORIGIN).send(body('customer'));
    expect(none.status).toBe(401);
    const customer = await jwks.signCustomerToken({ sub: 'cus-1' });
    const foreign = await request(app)
      .post('/api/v1/push/subscriptions')
      .set('Cookie', `bp_customer=${customer}`)
      .set('Origin', 'https://evil.example')
      .send(body('customer'));
    expect(foreign.status).toBe(403);
    const missing = await request(app)
      .post('/api/v1/push/subscriptions')
      .set('Cookie', `bp_customer=${customer}`)
      .send(body('customer'));
    expect(missing.status).toBe(403);
  });

  it('subscribes a staff device only with orders.view', async () => {
    const viewer = await jwks.signStaffToken({ role: 'staff', perms: ['orders.view'] });
    const noPerms = await jwks.signStaffToken({ role: 'staff', perms: [] });
    const ok = await request(app)
      .post('/api/v1/push/subscriptions')
      .set('Cookie', `bp_staff=${viewer}`)
      .set('Origin', ORIGIN)
      .send(body('staff'));
    expect(ok.status).toBe(201);
    const denied = await request(app)
      .post('/api/v1/push/subscriptions')
      .set('Cookie', `bp_staff=${noPerms}`)
      .set('Origin', ORIGIN)
      .send(body('staff'));
    expect(denied.status).toBe(403);
    const anonymous = await request(app).post('/api/v1/push/subscriptions').set('Origin', ORIGIN).send(body('staff'));
    expect(anonymous.status).toBe(401);
  });
});

describe('DELETE /api/v1/push/subscriptions/:id', () => {
  it('unsubscribes with the id from the subscribe answer, then answers 404', async () => {
    const created = await request(app)
      .post('/api/v1/push/subscriptions')
      .send(body('guest', { order_id: 'ord-1', tracking_token: token }));
    const first = await request(app).delete(`/api/v1/push/subscriptions/${String(created.body.id)}`);
    expect(first.status).toBe(204);
    const second = await request(app).delete(`/api/v1/push/subscriptions/${String(created.body.id)}`);
    expect(second.status).toBe(404);
  });

  it('answers 404 for an id that is not a uuid', async () => {
    const res = await request(app).delete('/api/v1/push/subscriptions/not-an-id');
    expect(res.status).toBe(404);
  });
});

describe('contract', () => {
  it('registers no route the contract does not declare', () => {
    expect(routesMissingFromContract(app, 'notify').filter((route) => route !== 'GET /v1/ping')).toEqual([]);
  });

  it('refuses every caller the contract does not allow', async () => {
    expect(await checkPermissionMatrix(app, 'notify', jwks)).toEqual([]);
  });
});
