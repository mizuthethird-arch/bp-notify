import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAuth, createLogger, type Broker } from '@barpraza/service-kit';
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
import { createSmtpMailSender } from '../src/adapters/providers/smtp-mail.js';
import { createWhatsappSender } from '../src/adapters/providers/whatsapp-cloud.js';
import { buildApp } from '../src/app.js';
import { createReviewMessagesService } from '../src/application/review-messages.service.js';
import { createSupplierMessagesService } from '../src/application/supplier-messages.service.js';
import { hashRecipient } from '../src/domain/events.js';
import { webhookDeps } from './helpers/webhook-deps.js';
import { startFakeSmtp, type FakeSmtp } from './helpers/fake-smtp.js';

const VENUE = 'venue-1';
const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;
const order = { subject: 'Pedido 12', text: 'Pulpo <2 kg>\nSal' };
const email = { channel: 'email', to: 'lonxa@proveedor.test', ...order };
const whatsapp = { channel: 'whatsapp', to: '+34 600 000 123', ...order };

let mysql: MysqlHandle;
let db: TestDatabase;
let smtp: FakeSmtp;
let jwks: TestJwks;
let http: Server;
let baseUrl: string;
let app: ReturnType<typeof buildApp>;
let whatsappAnswer: { status: number; body: unknown };
const whatsappCalls: { url: string | undefined; auth: string | undefined; body: unknown }[] = [];

function buildTestApp() {
  const auth = createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer });
  const alerts = { service: { listRules: () => Promise.resolve([]) }, auth };
  const mailSender = createSmtpMailSender({ host: '127.0.0.1', port: smtp.port, from: 'no-reply@barpraza.test' });
  const reviews = createReviewMessagesService({ pool: db.pool, mailSender, recipientSalt: 'salt' });
  const service = createSupplierMessagesService({
    pool: db.pool,
    mailSender,
    whatsappSender: createWhatsappSender({ url: `${baseUrl}/v21.0/dev-phone-id`, token: 'dev' }),
    venueId: VENUE,
    recipientSalt: 'salt',
  });
  return buildApp(
    'bp-notify',
    db.pool,
    createLogger('silent'),
    broker,
    undefined,
    alerts,
    { service, reviews, direct: { send: () => Promise.resolve('invalid' as const) }, auth },
    webhookDeps,
  );
}

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  smtp = await startFakeSmtp();
  jwks = await startTestJwks();
  http = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      whatsappCalls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.statusCode = whatsappAnswer.status;
      res.end(JSON.stringify(whatsappAnswer.body));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
  app = buildTestApp();
});

afterAll(async () => {
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await jwks.close();
  await smtp.close();
  await db.drop();
  await mysql.stop();
});

beforeEach(async () => {
  await db.pool.query('DELETE FROM notifications');
  smtp.received.length = 0;
  whatsappCalls.length = 0;
  whatsappAnswer = { status: 200, body: { messages: [{ id: 'wamid.1' }] } };
});

async function askReview(body: object, scope = 'messages.review') {
  const token = await jwks.signServiceToken({ sub: 'growth', scope });
  return request(app).post('/internal/review-messages').set('Authorization', `Bearer ${token}`).send(body);
}

async function send(body: object, scope = 'messages.send') {
  const token = await jwks.signServiceToken({ sub: 'procurement', scope });
  return request(app).post('/internal/messages').set('Authorization', `Bearer ${token}`).send(body);
}

async function log() {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM notifications');
  return rows;
}

describe('POST /internal/review-messages', () => {
  const ORDER = '33333333-3333-4333-8333-333333333333';
  const review = { order_id: ORDER, review_url: 'https://search.google.com/local/writereview?placeid=dev' };
  const contact = (email: string | null, customerId: string | null) =>
    db.pool.query(
      'REPLACE INTO order_contacts (order_id, venue_id, email, phone, customer_id, locale) VALUES (?, ?, ?, ?, ?, ?)',
      [ORDER, VENUE, email, '34600000123', customerId, 'gl'],
    );
  const consent = (granted: number) =>
    db.pool.query("REPLACE INTO customer_consents (customer_id, kind, granted) VALUES ('cus-1', 'marketing', ?)", [
      granted,
    ]);

  it('sends one mail in the language of the customer', async () => {
    await contact('ana@cliente.test', 'cus-1');
    await consent(1);
    const res = await askReview(review);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'notify', 'postInternalReviewMessages');
    expect(smtp.received).toHaveLength(1);
    expect((await log())[0]).toMatchObject({
      id: res.body.notification_id,
      customer_id: 'cus-1',
      template: 'review_request',
      locale: 'gl',
      status: 'sent',
    });
  });

  it('answers no_consent for no consent, a guest, no address or an unknown order', async () => {
    await contact('ana@cliente.test', 'cus-1');
    await consent(0);
    const refused = await askReview(review);
    expect([refused.status, refused.body.error.code]).toEqual([409, 'no_consent']);
    await consent(1);
    await contact('ana@cliente.test', null);
    expect((await askReview(review)).status).toBe(409);
    await contact(null, 'cus-1');
    expect((await askReview(review)).status).toBe(409);
    expect((await askReview({ ...review, order_id: '44444444-4444-4444-8444-444444444444' })).status).toBe(409);
    expect(smtp.received).toEqual([]);
  });

  it('answers 502 when the mail server refuses, and when the text is missing', async () => {
    await contact('reject@cliente.test', 'cus-1');
    await consent(1);
    const res = await askReview(review);
    expect([res.status, res.body.error.code]).toEqual([502, 'send_failed']);
    expect((await log())[0]?.['status']).toBe('failed');
    await db.pool.query("UPDATE notification_templates SET `key` = 'hidden' WHERE `key` = 'review_request'");
    expect((await askReview(review)).status).toBe(502);
    await db.pool.query("UPDATE notification_templates SET `key` = 'review_request' WHERE `key` = 'hidden'");
  });

  it('refuses a wrong body and another scope', async () => {
    for (const body of [{}, { ...review, order_id: 'x' }, { ...review, review_url: 'javascript:alert(1)' }]) {
      expect((await askReview(body)).status).toBe(422);
    }
    expect((await askReview(review, 'messages.send')).status).toBe(403);
  });
});

describe('POST /internal/messages', () => {
  it('sends an email with its text escaped and logs it without the address or the text', async () => {
    const res = await send(email);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'notify', 'postInternalMessages');
    expect(smtp.received).toHaveLength(1);
    expect(smtp.received[0]).toContain('To: lonxa@proveedor.test');
    expect(smtp.received[0]).toContain('<p>Pulpo &lt;2 kg&gt;<br>Sal</p>');
    const [row] = await log();
    expect(row).toMatchObject({
      id: res.body.notification_id,
      venue_id: VENUE,
      channel: 'email',
      template: 'supplier_message',
      recipient_hash: hashRecipient(email.to, 'salt'),
      phone_last3: null,
      status: 'sent',
      provider_id: 'fake-1',
      attempts: 1,
      variables: null,
    });
  });

  it('sends a WhatsApp text to the digits of the phone', async () => {
    const res = await send(whatsapp);
    expect(res.status).toBe(200);
    expect(whatsappCalls).toEqual([
      {
        url: '/v21.0/dev-phone-id/messages',
        auth: 'Bearer dev',
        body: { messaging_product: 'whatsapp', to: '34600000123', type: 'text', text: { body: order.text } },
      },
    ]);
    expect((await log())[0]).toMatchObject({ channel: 'whatsapp', phone_last3: '123', provider_id: 'wamid.1' });
  });

  it.each([
    ['a refusal', { status: 400, body: { error: { message: 'not allowed' } } }, 'whatsapp_400'],
    ['an answer without an id', { status: 200, body: { messages: [] } }, 'send_failed'],
  ])('answers 502 on %s from WhatsApp and logs it as failed', async (_name, answer, error) => {
    whatsappAnswer = answer;
    const res = await send(whatsapp);
    expect(res.status).toBe(502);
    expectMatchesOpenApi(res, 'notify', 'postInternalMessages');
    expect(res.body.error.code).toBe('send_failed');
    expect((await log())[0]).toMatchObject({ status: 'failed', last_error: error, next_retry_at: null });
  });

  it('answers 502 when the mail server refuses the address', async () => {
    const res = await send({ ...email, to: 'reject@proveedor.test' });
    expect(res.status).toBe(502);
    expect((await log())[0]?.['status']).toBe('failed');
  });

  it.each([
    { ...email, to: 'lonxa' },
    { ...email, to: 'a@b.test\r\nBcc: x@y.test' },
    { ...email, text: '' },
    { ...email, subject: 'x'.repeat(201) },
    { ...email, extra: 1 },
    { ...email, channel: 'sms' },
    { ...whatsapp, to: 'lonxa@proveedor.test' },
    {},
  ])('refuses a body that does not match and sends nothing: %j', async (body) => {
    const res = await send(body);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('validation_error');
    expect(await log()).toEqual([]);
  });

  it('refuses another scope, a browser and no token', async () => {
    expect((await send(email, 'jobs.run')).status).toBe(403);
    expect((await request(app).post('/internal/messages').set('Cookie', 'a=1').send(email)).status).toBe(403);
    expect((await request(app).post('/internal/messages').send(email)).status).toBe(401);
    expect(smtp.received).toEqual([]);
  });

  it('follows the contract', async () => {
    expect(routesMissingFromContract(app, 'notify').filter((route) => route !== 'GET /v1/ping')).toEqual([]);
    expect(await checkPermissionMatrix(app, 'notify', jwks)).toEqual([]);
  });
});
