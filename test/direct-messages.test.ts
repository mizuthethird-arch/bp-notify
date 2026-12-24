import { createAuth, createLogger, type Broker } from '@barpraza/service-kit';
import {
  expectMatchesOpenApi,
  startMysql,
  startTestJwks,
  type MysqlHandle,
  type TestDatabase,
  type TestJwks,
} from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createDirectMessagesService } from '../src/application/direct-messages.service.js';
import { createPushService } from '../src/application/push.service.js';
import { hashRecipient } from '../src/domain/events.js';
import { saveSubscription } from '../src/infrastructure/push.repository.js';
import { webhookDeps } from './helpers/webhook-deps.js';

const invitation = {
  template: 'staff_invitation',
  channel: 'email',
  to: 'ana@example.test',
  locale: 'gl',
  variables: { link: 'https://panel.test/auth/invite#token=secret-token' },
};
const waitlist = { template: 'waitlist_reopened', locale: 'es', variables: { url: 'https://bar.test/carta' } };
const sms = { ...waitlist, channel: 'sms', to: '600 000 123' };
const push = { ...waitlist, channel: 'push', to: 'cus-1' };

const sendMail = vi.fn();
const sendSms = vi.fn();
const sendPush = vi.fn();
let mysql: MysqlHandle;
let db: TestDatabase;
let jwks: TestJwks;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  jwks = await startTestJwks();
  const auth = createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer });
  const direct = createDirectMessagesService({
    pool: db.pool,
    mailSender: { send: sendMail },
    smsSender: { send: sendSms },
    push: createPushService({ pool: db.pool, sender: { send: sendPush }, venueId: 'venue-1', allowedOrigins: [] }),
    venueId: 'venue-1',
    recipientSalt: 'salt',
  });
  app = buildApp(
    'bp-notify',
    db.pool,
    createLogger('silent'),
    {} as Broker,
    undefined,
    undefined,
    {
      service: { send: () => Promise.resolve(null) },
      reviews: { send: () => Promise.resolve('no_consent') },
      direct,
      auth,
    },
    webhookDeps,
  );
});
afterAll(async () => {
  await jwks.close();
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM notifications');
  await db.pool.query('DELETE FROM push_subscriptions');
  sendMail.mockReset().mockResolvedValue({ providerId: 'm-1' });
  sendSms.mockReset().mockResolvedValue({ providerId: 'SM1' });
  sendPush.mockReset().mockResolvedValue('sent');
});

async function send(body: object, scope = 'notifications.send') {
  const token = await jwks.signServiceToken({ sub: 'identity', scope });
  const res = await request(app).post('/internal/notifications').set('Authorization', `Bearer ${token}`).send(body);
  expectMatchesOpenApi(res, 'notify', 'postInternalNotifications');
  return res;
}
const refusal = (res: { status: number; body: { error?: { code: string } } }) => [res.status, res.body.error?.code];

async function log() {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM notifications');
  return rows;
}
const addDevice = () =>
  saveSubscription(db.pool, {
    venueId: 'venue-1',
    kind: 'customer',
    scope: 'cus-1',
    locale: 'es',
    target: { endpoint: 'https://push.test/1', p256dh: 'p', auth: 'a' },
    expiresAt: null,
    staff: null,
  });

describe('POST /internal/notifications', () => {
  it('sends a mail and logs it without its address, its link or its token', async () => {
    const res = await send(invitation);
    expect(res.status).toBe(200);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: 'ana@example.test',
        subject: 'Convidáronte ao equipo de Bar Praza',
        text: expect.stringContaining(invitation.variables.link),
      }),
    );
    const rows = await log();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: res.body.notification_id,
      template: 'staff_invitation',
      status: 'sent',
      provider_id: 'm-1',
      recipient_hash: hashRecipient('ana@example.test', 'salt'),
      variables: null,
    });
    expect(JSON.stringify(rows)).not.toMatch(/secret-token|ana@/);
  });

  it('sends an SMS to the number with its country code', async () => {
    expect((await send(sms)).status).toBe(200);
    expect(sendSms).toHaveBeenCalledExactlyOnceWith({
      to: '34600000123',
      text: 'Bar Praza: ya puedes pedir otra vez. https://bar.test/carta',
      notificationId: expect.any(String),
    });
    expect((await log())[0]).toMatchObject({ channel: 'sms', phone_last3: '123' });
  });

  it('pushes to the devices of a customer', async () => {
    await addDevice();
    expect((await send(push)).status).toBe(200);
    expect(JSON.parse(String(sendPush.mock.calls[0]?.[1]))).toEqual({
      title: 'Bar Praza',
      body: 'Ya puedes pedir otra vez',
      url: 'https://bar.test/carta',
      tag: 'waitlist_reopened',
    });
    expect((await log())[0]).toMatchObject({ channel: 'push', customer_id: 'cus-1', status: 'sent' });
  });

  it('says when the customer has no device, or only one that is gone', async () => {
    expect(refusal(await send(push))).toEqual([409, 'no_device']);
    await addDevice();
    sendPush.mockResolvedValue('gone');
    expect(refusal(await send(push))).toEqual([409, 'no_device']);
    expect((await log()).map((row) => row['last_error'])).toEqual(['no_device', 'no_device']);
  });

  it('answers send_failed when the provider refuses, and does not try again', async () => {
    sendMail.mockRejectedValue(new Error('refused for ana@example.test'));
    expect(refusal(await send(invitation))).toEqual([502, 'send_failed']);
    expect((await log())[0]).toMatchObject({ status: 'failed', last_error: 'send_failed', next_retry_at: null });
  });

  it.each([
    [{ ...invitation, template: 'other' }],
    [{ ...invitation, to: 'not-an-address' }],
    [{ ...invitation, channel: 'whatsapp' }],
    [{ ...invitation, channel: 'sms', to: '600000123' }],
    [{ ...invitation, variables: {} }],
    [{ ...invitation, variables: { link: 'javascript:alert(1)' } }],
    [{ ...invitation, variables: Object.fromEntries(Array.from({ length: 13 }, (_, n) => [`v${String(n)}`, 'x'])) }],
    [{ ...sms, to: 'abc' }],
    [{ ...invitation, extra: 1 }],
  ])('refuses %o', async (body) => {
    expect(refusal(await send(body))).toEqual([422, 'validation_error']);
    expect(await log()).toHaveLength(0);
  });

  it('needs a service token with its scope and no browser cookie', async () => {
    expect((await request(app).post('/internal/notifications').send(invitation)).status).toBe(401);
    expect((await send(invitation, 'messages.send')).status).toBe(403);
    const token = await jwks.signServiceToken({ sub: 'identity', scope: 'notifications.send' });
    const res = await request(app)
      .post('/internal/notifications')
      .set('Authorization', `Bearer ${token}`)
      .set('Cookie', 'bp=1')
      .send(invitation);
    expect(res.status).toBe(403);
    expect(sendMail).not.toHaveBeenCalled();
  });
});
