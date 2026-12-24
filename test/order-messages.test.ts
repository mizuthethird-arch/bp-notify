import { randomUUID } from 'node:crypto';
import { withTransaction, type EventEnvelope } from '@barpraza/service-kit';
import { startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotifyService } from '../src/application/notify.service.js';
import { createOrderMessagesService } from '../src/application/order-messages.service.js';
import { createRetryWorker } from '../src/application/retry.worker.js';
import { hashRecipient } from '../src/domain/events.js';

const VENUE = 'venue-1';
const PHONE = '34600000123';
let mysql: MysqlHandle;
let db: TestDatabase;
let flags: string[];
const mail = vi.fn();
const whatsapp = vi.fn();
const sms = vi.fn();

const isEnabled = (key: string) => Promise.resolve(flags.includes(key));

function services() {
  const notify = createNotifyService({
    pool: db.pool,
    mailSender: { send: mail },
    whatsappSender: { send: whatsapp },
    smsSender: { send: sms },
    isEnabled,
    venueId: VENUE,
    recipientSalt: 'salt',
  });
  const worker = createRetryWorker({
    pool: db.pool,
    notifyService: notify,
    pollMs: 30_000,
    contactRetentionDays: 90,
    onError: () => undefined,
  });
  return { notify, worker, messages: createOrderMessagesService({ pool: db.pool, recipientSalt: 'salt', isEnabled }) };
}

const envelope = (type: string, data: object) =>
  ({
    id: randomUUID(),
    type,
    occurred_at: new Date().toISOString(),
    producer: 'ordering',
    venue_id: VENUE,
    data,
  }) as unknown as EventEnvelope;

async function createOrder(change: object = {}): Promise<string> {
  const orderId = randomUUID();
  const event = envelope('order.created', {
    order_id: orderId,
    number: 45,
    channel: 'app',
    total_cents: 1200,
    pickup_at: '2026-12-23T12:30:00.000Z',
    customer_id: 'cus-1',
    customer_phone: '600 000 123',
    locale: 'es',
    ...change,
  });
  const { notify, messages } = services();
  await withTransaction(db.pool, async (tx) => {
    await notify.prepareEvent(event, tx);
    await messages.onCreated(tx, event as Extract<EventEnvelope, { type: 'order.created' }>);
  });
  return orderId;
}

/** Marks the order ready and reports how many devices got the push. */
async function makeReady(orderId: string, pushed: number): Promise<string | null> {
  const { messages } = services();
  const id = await withTransaction(db.pool, (tx) => messages.onReady(tx, orderId));
  if (id !== null) await messages.afterPush(id, pushed);
  return id;
}

const optIn = () =>
  db.pool.query('INSERT INTO whatsapp_opt_ins (phone_hash) VALUES (?)', [hashRecipient(PHONE, 'salt')]);

async function rows() {
  const [found] = await db.pool.query<RowDataPacket[]>(
    'SELECT channel, template, status, attempts, last_error FROM notifications ORDER BY created_at, channel DESC',
  );
  return found;
}

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  for (const table of ['notifications', 'order_contacts', 'order_tracking', 'whatsapp_opt_ins', 'outbox']) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  flags = ['channels.whatsapp', 'channels.sms'];
  mail.mockReset().mockResolvedValue({ providerId: 'mail-1' });
  whatsapp.mockReset().mockResolvedValue({ providerId: 'wamid.1' });
  sms.mockReset().mockResolvedValue({ providerId: 'SM1' });
});

describe('the confirmation on WhatsApp', () => {
  it('goes to a customer who wrote to the bar, with the local pickup time', async () => {
    await optIn();
    await createOrder();
    await services().worker.runTick();
    expect(whatsapp).toHaveBeenCalledOnce();
    expect(whatsapp.mock.calls[0]?.[0]).toMatchObject({ to: PHONE });
    expect(whatsapp.mock.calls[0]?.[0].text).toContain('pedido 45 confirmado para las 13:30');
    expect(await rows()).toEqual([
      { channel: 'whatsapp', template: 'order_confirmed', status: 'sent', attempts: 1, last_error: null },
    ]);
  });

  it('is written in Galician for a customer who uses it', async () => {
    await optIn();
    await createOrder({ locale: 'gl' });
    await services().worker.runTick();
    expect(whatsapp.mock.calls[0]?.[0].text).toContain('Avisámoste aquí');
  });

  it('is not sent without the opt-in, with the flag off or without a phone', async () => {
    await createOrder();
    await optIn();
    flags = [];
    await createOrder();
    flags = ['channels.whatsapp'];
    await createOrder({ customer_phone: null });
    await createOrder({ customer_phone: '12' });
    expect(await rows()).toEqual([]);
  });

  it('is tried again when WhatsApp fails, and never becomes an SMS', async () => {
    whatsapp.mockRejectedValue(new Error('whatsapp_500'));
    await optIn();
    await createOrder();
    await services().worker.runTick();
    expect(await rows()).toEqual([
      { channel: 'whatsapp', template: 'order_confirmed', status: 'queued', attempts: 1, last_error: 'whatsapp_500' },
    ]);
  });
});

describe('the ready message', () => {
  it('goes by SMS when no push was possible', async () => {
    const id = await makeReady(await createOrder(), 0);
    await services().worker.runTick();
    expect(sms).toHaveBeenCalledWith({
      to: PHONE,
      text: 'Bar Praza: tu pedido 45 ya se puede recoger.',
      notificationId: id,
    });
    expect(await rows()).toMatchObject([{ channel: 'sms', status: 'sent' }]);
  });

  it('is skipped when the push reached a device', async () => {
    await makeReady(await createOrder(), 1);
    await services().worker.runTick();
    expect(sms).not.toHaveBeenCalled();
    expect(await rows()).toMatchObject([{ channel: 'sms', status: 'skipped', last_error: 'push_sent' }]);
  });

  it('waits for the push before it goes', async () => {
    const orderId = await createOrder();
    await withTransaction(db.pool, (tx) => services().messages.onReady(tx, orderId));
    await services().worker.runTick();
    expect(sms).not.toHaveBeenCalled();
  });

  it('goes on WhatsApp to a customer who uses it there', async () => {
    const orderId = await createOrder();
    await optIn();
    await makeReady(orderId, 0);
    await services().worker.runTick();
    expect(whatsapp.mock.calls[0]?.[0].text).toBe('Bar Praza: tu pedido 45 está listo. Ya puedes recogerlo.');
    expect(sms).not.toHaveBeenCalled();
  });

  it('goes by SMS at once when WhatsApp fails', async () => {
    whatsapp.mockRejectedValue(new Error('whatsapp_400'));
    const orderId = await createOrder();
    await optIn();
    await makeReady(orderId, 0);
    await services().worker.runTick();
    await services().worker.runTick();
    expect(whatsapp).toHaveBeenCalledOnce();
    expect(sms).toHaveBeenCalledOnce();
    expect(await rows()).toMatchObject([
      { channel: 'whatsapp', status: 'failed', last_error: 'whatsapp_400' },
      { channel: 'sms', status: 'sent' },
    ]);
  });

  it('is tried again on WhatsApp when SMS is off', async () => {
    whatsapp.mockRejectedValue(new Error('whatsapp_400'));
    flags = ['channels.whatsapp'];
    const orderId = await createOrder();
    await optIn();
    await makeReady(orderId, 0);
    await services().worker.runTick();
    expect(await rows()).toMatchObject([{ channel: 'whatsapp', status: 'queued', attempts: 1 }]);
  });

  it('is not queued without a phone, without the order or with both flags off', async () => {
    expect(await makeReady(await createOrder({ customer_phone: null, customer_email: 'a@b.test' }), 0)).toBeNull();
    expect(await makeReady('unknown', 0)).toBeNull();
    flags = [];
    expect(await makeReady(await createOrder(), 0)).toBeNull();
  });

  it('leaves the number out when the order is not tracked', async () => {
    const orderId = await createOrder();
    await db.pool.query('DELETE FROM order_tracking');
    await makeReady(orderId, 0);
    await services().worker.runTick();
    expect(sms.mock.calls[0]?.[0].text).toBe('Bar Praza: tu pedido  ya se puede recoger.');
  });

  it('fails when the contact is gone, and when no provider is set', async () => {
    await makeReady(await createOrder(), 0);
    await db.pool.query('UPDATE order_contacts SET phone = NULL');
    await services().worker.runTick();
    expect(await rows()).toMatchObject([{ status: 'failed', last_error: 'contact_missing' }]);

    await db.pool.query('DELETE FROM notifications');
    await makeReady(await createOrder(), 0);
    const notifyService = createNotifyService({ pool: db.pool, mailSender: { send: mail }, venueId: VENUE });
    const options = { pool: db.pool, notifyService, pollMs: 1000, contactRetentionDays: 90, onError: vi.fn() };
    await createRetryWorker(options).runTick();
    expect(await rows()).toMatchObject([{ status: 'queued', last_error: 'provider_missing' }]);
  });
});

describe('the erasure of a customer', () => {
  it('forgets the opt-in and the phone', async () => {
    await optIn();
    await createOrder();
    const event = envelope('customer.erasure_requested', { customer_id: 'cus-1', request_id: 'req-1' });
    await withTransaction(db.pool, (tx) => services().notify.prepareEvent(event, tx));
    for (const table of ['whatsapp_opt_ins', 'order_contacts', 'notifications']) {
      const [found] = await db.pool.query<RowDataPacket[]>(`SELECT 1 FROM ${table}`);
      expect(found).toEqual([]);
    }
  });
});
