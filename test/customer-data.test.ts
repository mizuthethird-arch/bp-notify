import { randomUUID } from 'node:crypto';
import { createAuth, createLogger, createService } from '@barpraza/service-kit';
import {
  expectMatchesOpenApi,
  startMysql,
  startTestJwks,
  type MysqlHandle,
  type TestDatabase,
  type TestJwks,
} from '@barpraza/testing';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerCustomerDataRoutes } from '../src/http/customer-data.js';

const ANA = '55555555-5555-4555-8555-555555555551';
const BEA = '55555555-5555-4555-8555-555555555552';

let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let app: Express;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  jwks = await startTestJwks();
  const auth = createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer });
  app = createService({
    serviceName: 'bp-notify',
    logger: createLogger('silent'),
    ping: () => Promise.resolve(),
    pingBroker: () => Promise.resolve(),
    routes: (service) => {
      registerCustomerDataRoutes(service, { pool: db.pool, auth });
    },
  });
});
afterAll(async () => {
  await jwks.close();
  await db.drop();
  await mysql.stop();
});

const insert = (table: string, row: object) => db.pool.query(`INSERT INTO ${table} SET ?`, [row]);

const read = async (customerId: string, scope = 'customers.data') =>
  request(app)
    .get(`/internal/customers/${customerId}/data`)
    .set('Authorization', `Bearer ${await jwks.signServiceToken({ sub: 'customers', scope })}`);

describe('the data of a customer in notify', () => {
  it('answers the messages, addresses, consents and devices of that customer only', async () => {
    await insert('notifications', {
      id: randomUUID(),
      venue_id: 'venue-1',
      customer_id: ANA,
      recipient_hash: 'f'.repeat(64),
      channel: 'email',
      template: 'order_ready',
      status: 'sent',
      variables: JSON.stringify({ secret: 'not-exported' }),
    });
    await insert('order_contacts', {
      order_id: 'ord-1',
      venue_id: 'venue-1',
      email: 'ana@example.com',
      phone: '+34600000123',
      customer_id: ANA,
    });
    await insert('customer_consents', { customer_id: ANA, kind: 'marketing', granted: 1 });
    await insert('push_subscriptions', {
      id: randomUUID(),
      venue_id: 'venue-1',
      kind: 'customer',
      scope: ANA,
      endpoint: 'https://push.example.com/device',
      endpoint_hash: 'e'.repeat(64),
      p256dh: 'key',
      auth: 'auth-secret',
    });
    const res = await read(ANA);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expectMatchesOpenApi(res, 'notify', 'getInternalCustomersByIdData');
    expect(res.body).toMatchObject({
      messages: [{ channel: 'email', template: 'order_ready', status: 'sent' }],
      order_contacts: [{ order_id: 'ord-1', email: 'ana@example.com', phone: '+34600000123' }],
      consents: [{ kind: 'marketing', granted: 1 }],
      devices: [{ locale: 'es' }],
    });
    expect(JSON.stringify(res.body)).not.toMatch(/not-exported|auth-secret|push\.example/);
    expect((await read(BEA)).body).toEqual({ messages: [], order_contacts: [], consents: [], devices: [] });
  });

  it('is only for a service token with customers.data', async () => {
    expect((await read(ANA, 'orders.history')).status).toBe(403);
    expect((await request(app).get(`/internal/customers/${ANA}/data`)).status).toBe(401);
  });
});
