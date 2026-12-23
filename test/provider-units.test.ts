import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTwilioSender } from '../src/adapters/providers/twilio-sms.js';
import { phoneDigits } from '../src/domain/phone.js';
import { isSignedByTwilio, isSignedByWhatsapp, twilioSignature } from '../src/domain/webhook-signature.js';
import { createFlags } from '../src/infrastructure/flags.js';

let server: Server;
let url: string;
let answer: { status: number; body: string };
let calls: { req: IncomingMessage; body: string }[];

beforeEach(async () => {
  calls = [];
  answer = { status: 200, body: '{}' };
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      calls.push({ req, body });
      res.statusCode = answer.status;
      res.end(answer.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('phoneDigits', () => {
  it.each([
    ['600 000 123', '34600000123'],
    ['+34 600-000-123', '34600000123'],
    ['0034600000123', '34600000123'],
    ['+351 912 345 678', '351912345678'],
    ['', ''],
  ])('reads %s', (phone, digits) => {
    expect(phoneDigits(phone)).toBe(digits);
  });
});

describe('webhook signatures', () => {
  it('accepts the exact WhatsApp body only', () => {
    const header = `sha256=${createHmac('sha256', 'secret').update('{"a":1}').digest('hex')}`;
    expect(isSignedByWhatsapp('secret', '{"a":1}', header)).toBe(true);
    expect(isSignedByWhatsapp('secret', '{"a":2}', header)).toBe(false);
    expect(isSignedByWhatsapp('other', '{"a":1}', header)).toBe(false);
    expect(isSignedByWhatsapp('secret', '{"a":1}', '')).toBe(false);
  });

  it('signs the address and the fields in order of name, as Twilio does', () => {
    const expected = createHmac('sha1', 'token').update('https://bar.test/sms?n=1A1B2').digest('base64');
    expect(twilioSignature('token', 'https://bar.test/sms?n=1', { B: '2', A: '1' })).toBe(expected);
    expect(isSignedByTwilio('token', 'https://bar.test/sms?n=1', { A: '1', B: '2' }, expected)).toBe(true);
    expect(isSignedByTwilio('token', 'https://bar.test/sms?n=2', { A: '1', B: '2' }, expected)).toBe(false);
  });
});

describe('createTwilioSender', () => {
  const send = () =>
    createTwilioSender({
      url,
      accountSid: 'AC1',
      authToken: 'token',
      from: '+34900000000',
      webhooksUrl: 'https://bar.test/webhooks',
    }).send({ to: '34600000123', text: 'Listo', notificationId: 'n-1' });

  it('sends the text and asks for the receipt', async () => {
    answer = { status: 201, body: '{"sid":"SM1"}' };
    expect(await send()).toEqual({ providerId: 'SM1' });
    expect(calls[0]?.req.url).toBe('/2010-04-01/Accounts/AC1/Messages.json');
    expect(calls[0]?.req.headers.authorization).toBe(`Basic ${Buffer.from('AC1:token').toString('base64')}`);
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body))).toEqual({
      To: '+34600000123',
      From: '+34900000000',
      Body: 'Listo',
      StatusCallback: 'https://bar.test/webhooks/sms/twilio?n=n-1',
    });
  });

  it('fails with the status, without the text of the provider', async () => {
    answer = { status: 400, body: '{"message":"+34600000123 is not valid"}' };
    await expect(send()).rejects.toThrow(/^sms_400$/);
  });
});

describe('createFlags', () => {
  const on = (key: string) =>
    JSON.stringify({
      items: [
        { key, enabled: true },
        { key: 'off', enabled: false },
      ],
    });

  it('reads the flags once in 30 seconds', async () => {
    let time = 0;
    answer.body = on('channels.sms');
    const getServiceToken = vi.fn().mockResolvedValue('t');
    const isEnabled = createFlags({ opsUrl: url, getServiceToken, now: () => time });
    expect([await isEnabled('channels.sms'), await isEnabled('off')]).toEqual([true, false]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.req.headers.authorization).toBe('Bearer t');
    expect(getServiceToken).toHaveBeenCalledWith('flags.read');
    time = 30_000;
    answer.body = on('other');
    expect(await isEnabled('channels.sms')).toBe(false);
  });

  it('starts off and keeps the last answer while ops fails', async () => {
    let time = 0;
    answer.status = 503;
    const isEnabled = createFlags({ opsUrl: url, getServiceToken: () => Promise.resolve('t'), now: () => time });
    expect(await isEnabled('channels.sms')).toBe(false);
    answer = { status: 200, body: on('channels.sms') };
    time = 30_000;
    expect(await isEnabled('channels.sms')).toBe(true);
    answer.body = 'not json';
    time = 60_000;
    expect(await isEnabled('channels.sms')).toBe(true);
  });
});
