import { createHmac, randomUUID } from 'node:crypto';
import { createLogger, type Broker } from '@barpraza/service-kit';
import {
  checkPermissionMatrix,
  expectMatchesOpenApi,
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
import { createProviderWebhooksService } from '../src/application/provider-webhooks.service.js';
import { hashRecipient } from '../src/domain/events.js';
import { twilioSignature } from '../src/domain/webhook-signature.js';

const APP_SECRET = 'whatsapp-app-secret';
const VERIFY_TOKEN = 'whatsapp-verify-token';
const SMS_TOKEN = 'sms-auth-token-for-tests';
const WEBHOOKS_URL = 'https://api.bar.test/api/v1/webhooks';
const PHONE = '34600000123';
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;

const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let app: ReturnType<typeof buildApp>;
let flags: string[];

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  jwks = await startTestJwks();
  const service = createProviderWebhooksService({
    pool: db.pool,
    venueId: 'venue-1',
    recipientSalt: 'salt',
    isEnabled: (key) => Promise.resolve(flags.includes(key)),
  });
  app = buildApp('bp-notify', db.pool, createLogger('silent'), broker, undefined, undefined, undefined, {
    service,
    whatsappAppSecret: APP_SECRET,
    whatsappVerifyToken: VERIFY_TOKEN,
    smsAuthToken: SMS_TOKEN,
    webhooksUrl: WEBHOOKS_URL,
  });
});
afterAll(async () => {
  await jwks.close();
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  for (const table of ['notifications', 'whatsapp_opt_ins', 'inbox', 'outbox']) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  flags = ['channels.whatsapp', 'channels.sms'];
});

const message = (change: object = {}) => ({
  from: PHONE,
  id: 'wamid.in',
  timestamp: String(NOW),
  type: 'text',
  text: { body: 'Hola' },
  ...change,
});
const payload = (value: object) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ value }] }] });

function postWhatsapp(body: object, secret = APP_SECRET) {
  const raw = JSON.stringify(body);
  return request(app)
    .post('/api/v1/webhooks/whatsapp')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`)
    .send(raw);
}
const receive = (change: object = {}) => postWhatsapp(payload({ messages: [message(change)] }));
const report = (change: object = {}) =>
  postWhatsapp(payload({ statuses: [{ id: 'wamid.out', status: 'failed', timestamp: String(NOW), ...change }] }));

function postReceipt(id: string, fields: Record<string, string> = {}, { provider = 'twilio', token = SMS_TOKEN } = {}) {
  const form = { MessageSid: 'SM1', MessageStatus: 'delivered', ...fields };
  return request(app)
    .post(`/api/v1/webhooks/sms/${provider}?n=${id}`)
    .type('form')
    .set('X-Twilio-Signature', twilioSignature(token, `${WEBHOOKS_URL}/sms/twilio?n=${id}`, form))
    .send(form);
}

async function events() {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT type, payload FROM outbox');
  return rows.map((row) => ({ type: row['type'], data: (row['payload'] as { data: object }).data }));
}
async function optIns() {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT phone_hash FROM whatsapp_opt_ins');
  return rows.map((row) => row['phone_hash']);
}
async function notification(change: Record<string, string> = {}): Promise<string> {
  const id = randomUUID();
  const row = { channel: 'sms', template: 'order_ready', status: 'sent', provider_id: 'SM1', ...change };
  await db.pool.query(
    `INSERT INTO notifications (id, venue_id, recipient_hash, phone_last3, channel, template, locale, status, provider_id, variables)
     VALUES (?, 'venue-1', ?, '123', ?, ?, 'es', ?, ?, '{"orderId":"o-1"}')`,
    [id, 'a'.repeat(64), row.channel, row.template, row.status, row.provider_id],
  );
  return id;
}
async function log() {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT channel, status, last_error FROM notifications ORDER BY created_at, channel DESC',
  );
  return rows;
}

describe('GET /webhooks/whatsapp', () => {
  const verify = (query: object) => request(app).get('/api/v1/webhooks/whatsapp').query(query);
  const good = { 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '12345' };

  it('answers the challenge as plain text', async () => {
    const res = await verify({ ...good, 'hub.challenge': '<b>1</b>' });
    expect([res.status, res.text, res.type]).toEqual([200, '<b>1</b>', 'text/plain']);
  });

  it('refuses another token, another mode and no query', async () => {
    for (const query of [{ ...good, 'hub.verify_token': 'x' }, { ...good, 'hub.mode': 'x' }, {}]) {
      expect((await verify(query)).status).toBe(401);
    }
  });
});

describe('POST /webhooks/whatsapp', () => {
  it('publishes a message once and opts the customer in', async () => {
    const res = await receive();
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'notify', 'postWebhooksWhatsapp');
    await receive();
    expect(await events()).toEqual([
      {
        type: 'whatsapp.message_received',
        data: { message_id: 'wamid.in', phone: PHONE, text: 'Hola', sent_at: new Date(NOW * 1000).toISOString() },
      },
    ]);
    expect(await optIns()).toEqual([hashRecipient(PHONE, 'salt')]);
  });

  it.each(['BAJA', ' baixa ', 'Stop'])('opts out with %j', async (body) => {
    await receive();
    await receive({ id: 'wamid.2', text: { body } });
    expect(await optIns()).toEqual([]);
    expect(await events()).toHaveLength(2);
  });

  it('accepts a message without text and cuts a long one', async () => {
    await receive({ type: 'image', text: undefined });
    await receive({ id: 'wamid.2', text: { body: 'x'.repeat(1500) } });
    const texts = (await events()).map(({ data }) => (data as { text: string }).text.length);
    expect(texts.sort()).toEqual([0, 1000]);
  });

  it('ignores an old message and any message while the feature is off', async () => {
    expect((await receive({ timestamp: String(NOW - DAY - 60) })).status).toBe(200);
    flags = [];
    expect((await receive()).status).toBe(200);
    expect(await events()).toEqual([]);
  });

  it('refuses another signature, no signature and a body that does not match', async () => {
    const body = payload({ messages: [message()] });
    const refused = await postWhatsapp(body, 'another-secret');
    expect([refused.status, refused.body.error.code]).toEqual([401, 'invalid_signature']);
    expect((await request(app).post('/api/v1/webhooks/whatsapp').send(body)).status).toBe(401);
    expect((await postWhatsapp({ entry: 1 })).status).toBe(400);
    expect((await receive({ from: 'x' })).status).toBe(400);
    expect(await events()).toEqual([]);
  });

  it('marks a message as delivered, and nothing moves it back', async () => {
    await notification({ channel: 'whatsapp', provider_id: 'wamid.out' });
    for (const status of ['sent', 'delivered', 'read', 'failed']) await report({ status });
    expect(await log()).toEqual([{ channel: 'whatsapp', status: 'delivered', last_error: null }]);
    expect(await events()).toEqual([]);
  });

  it('sends "ready" by SMS once when WhatsApp could not deliver it', async () => {
    await notification({ channel: 'whatsapp', provider_id: 'wamid.out' });
    await report();
    await report();
    expect(await log()).toEqual([
      { channel: 'whatsapp', status: 'failed', last_error: 'not_delivered' },
      { channel: 'sms', status: 'queued', last_error: null },
    ]);
    expect(await events()).toMatchObject([{ type: 'notification.failed', data: { error: 'not_delivered' } }]);
  });

  it('sends no SMS for a confirmation, with SMS off, for an old status or an unknown message', async () => {
    await notification({ channel: 'whatsapp', provider_id: 'wamid.out', template: 'order_confirmed' });
    await report();
    flags = [];
    await notification({ channel: 'whatsapp', provider_id: 'wamid.two' });
    await report({ id: 'wamid.two' });
    await notification({ channel: 'whatsapp', provider_id: 'wamid.old' });
    await report({ id: 'wamid.old', timestamp: String(NOW - DAY - 60) });
    expect((await report({ id: 'wamid.unknown' })).status).toBe(200);
    expect((await log()).map((row) => `${String(row['channel'])} ${String(row['status'])}`).sort()).toEqual([
      'whatsapp failed',
      'whatsapp failed',
      'whatsapp sent',
    ]);
  });
});

describe('POST /webhooks/sms/{provider}', () => {
  it('marks the SMS as delivered', async () => {
    const id = await notification();
    const res = await postReceipt(id);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'notify', 'postWebhooksSmsByProvider');
    expect((await postReceipt(id, { MessageStatus: 'undelivered' })).status).toBe(200);
    expect(await log()).toEqual([{ channel: 'sms', status: 'delivered', last_error: null }]);
  });

  it('marks an SMS that did not arrive as failed and sends no other', async () => {
    const id = await notification();
    await postReceipt(id, { MessageStatus: 'sent' });
    await postReceipt(id, { MessageStatus: 'undelivered' });
    expect(await log()).toEqual([{ channel: 'sms', status: 'failed', last_error: 'not_delivered' }]);
    expect(await events()).toMatchObject([
      { type: 'notification.failed', data: { notification_id: id, channel: 'sms' } },
    ]);
  });

  it('refuses another signature, provider, address and an unknown or old notification', async () => {
    const id = await notification();
    expect((await postReceipt(id, {}, { token: 'another-token' })).status).toBe(401);
    expect((await postReceipt(id, {}, { provider: 'other' })).status).toBe(401);
    expect((await request(app).post(`/api/v1/webhooks/sms/twilio?n=${id}`)).status).toBe(401);
    expect((await postReceipt(randomUUID())).status).toBe(401);
    expect((await postReceipt(await notification({ channel: 'whatsapp' }))).status).toBe(401);
    await db.pool.query('UPDATE notifications SET created_at = DATE_SUB(NOW(3), INTERVAL 25 HOUR)');
    expect((await postReceipt(id)).status).toBe(401);
  });

  it('refuses a status it does not know', async () => {
    expect((await postReceipt(await notification(), { MessageStatus: 'other' })).status).toBe(400);
  });
});

it('follows the access rules of the contract', async () => {
  expect(await checkPermissionMatrix(app, 'notify', jwks)).toEqual([]);
});
