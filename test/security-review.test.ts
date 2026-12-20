import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { runMigrations } from '@barpraza/service-kit';
import { startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { generateVAPIDKeys } from 'web-push';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSmtpMailSender } from '../src/adapters/providers/smtp-mail.js';
import { createWebPushSender } from '../src/adapters/providers/web-push-sender.js';
import { createNotifyService } from '../src/application/notify.service.js';
import { safeSendError } from '../src/domain/error-meta.js';
import { eventToNotificationIntent, extractOrderContact, isDeliverableEmail } from '../src/domain/events.js';
import { renderTemplate } from '../src/domain/templates.js';
import { startFakeSmtp } from './helpers/fake-smtp.js';

const orderCreated = (email: string | undefined, extra: Record<string, unknown> = {}) =>
  ({
    id: randomUUID(),
    type: 'order.created',
    occurred_at: new Date().toISOString(),
    producer: 'ordering',
    venue_id: 'venue-1',
    data: {
      order_id: 'ord-1',
      number: 7,
      channel: 'app',
      total_cents: 1250,
      pickup_at: new Date().toISOString(),
      customer_email: email,
      ...extra,
    },
  }) as never;

describe('F1: logs and traces carry no contact data', () => {
  it('never logs an error message, only its name and code', async () => {
    const files = (await readdir('src', { recursive: true })).filter((name) => name.endsWith('.ts'));
    for (const file of files) {
      const source = await readFile(`src/${file}`, 'utf8');
      expect(source, file).not.toMatch(/logger\.\w+\([^;]*\.message/s);
      expect(source, file).not.toMatch(/err:\s*error instanceof Error/);
    }
  });

  it('keeps a stored send error to a short code, never an address', () => {
    expect(safeSendError(new Error('smtp_rcpt_550'))).toBe('smtp_rcpt_550');
    expect(safeSendError(new Error('550 5.1.1 <ana@example.com> refused'))).toBe('send_failed');
    expect(safeSendError('string_send_error')).toBe('string_send_error');
    expect(safeSendError(new Error('x'.repeat(100)))).toBe('send_failed');
    expect(safeSendError(undefined)).toBe('send_failed');
  });
});

describe('F2: template and header injection', () => {
  const template = { subject: 'Pedido {{orderNumber}}', body: '<p>{{name}} {{orderNumber}}</p>' };

  it('escapes markup in the html part', () => {
    const rendered = renderTemplate(template, { orderNumber: '7', name: '<img src=x onerror=alert(1)>"\'&' });
    expect(rendered.html).toBe('<p>&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp; 7</p>');
  });

  it('does not expand a placeholder written inside a value', () => {
    const rendered = renderTemplate(template, { orderNumber: '7', name: '{{orderNumber}}{{secret}}' });
    expect(rendered.html).toBe('<p>{{orderNumber}}{{secret}} 7</p>');
  });

  it('keeps the subject on one line', () => {
    const rendered = renderTemplate(template, { orderNumber: '7\r\nBcc: spy@example.com', name: 'x' });
    expect(rendered.subject).not.toMatch(/[\r\n]/);
  });

  it.each([
    ['a@example.com', true],
    ['ana.perez+bar@sub.example.gal', true],
    ['a@example.com, b@example.com', false],
    ['a@example.com\r\nBcc: z@example.com', false],
    ['a b@example.com', false],
    ['a@example.com>\nRCPT TO:<z@example.com', false],
    ['no-at-sign', false],
    ['@example.com', false],
    ['a@', false],
    [`${'a'.repeat(250)}@example.com`, false],
  ])('checks the recipient %j', (email, ok) => {
    expect(isDeliverableEmail(email)).toBe(ok);
  });

  it('stores no contact and sends nothing for a malformed customer email', () => {
    expect(extractOrderContact(orderCreated('a@example.com, b@example.com'))).toBeNull();
    expect(eventToNotificationIntent(orderCreated('a@example.com\r\nBcc: z@example.com'))).toBeNull();
    expect(extractOrderContact(orderCreated('ana@example.com'))?.email).toBe('ana@example.com');
  });

  it('uses a different random MIME boundary for every message', async () => {
    const smtp = await startFakeSmtp();
    try {
      const sender = createSmtpMailSender({ host: '127.0.0.1', port: smtp.port, from: 'no-reply@example.com' });
      const message = { to: 'ana@example.com', subject: 's', text: 't', html: '<p>t</p>' };
      await sender.send(message);
      await sender.send(message);
      const boundaries = smtp.received.map((raw) => /boundary="([^"]+)"/.exec(raw)?.[1]);
      expect(boundaries[0]).toMatch(/^bp-[0-9a-f]{32}$/);
      expect(boundaries[1]).toMatch(/^bp-[0-9a-f]{32}$/);
      expect(boundaries[0]).not.toBe(boundaries[1]);
    } finally {
      await smtp.close();
    }
  });
});

describe('F3: push delivery does not follow redirects', () => {
  it('fails with a short code and never calls the redirect target', async () => {
    let reached = false;
    const target = createServer((_req, res) => {
      reached = true;
      res.writeHead(201).end();
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as { port: number }).port;
    const redirector = createServer((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${String(targetPort)}/internal` }).end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    const redirectorPort = (redirector.address() as { port: number }).port;
    const keys = generateVAPIDKeys();
    const device = generateVAPIDKeys();
    const sender = createWebPushSender({
      subject: 'mailto:a@b.test',
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
    });

    await expect(
      sender.send(
        {
          endpoint: `http://127.0.0.1:${String(redirectorPort)}/x`,
          p256dh: device.publicKey,
          auth: 'AAAAAAAAAAAAAAAAAAAAAA',
        },
        'x',
      ),
    ).rejects.toThrow(/^push_failed$/);
    expect(reached).toBe(false);
    await Promise.all([new Promise((r) => target.close(r)), new Promise((r) => redirector.close(r))]);
  });
});

describe('F4: marketing and unsubscribe', () => {
  it('sends no marketing intent for any event notify consumes', () => {
    const types = [
      orderCreated('ana@example.com'),
      {
        ...orderCreated('ana@example.com'),
        type: 'order.cancelled',
        data: { order_id: 'o', reason: null, cancelled_by: null },
      },
      {
        ...orderCreated('ana@example.com'),
        type: 'order.status_changed',
        data: { order_id: 'o', from: 'new', to: 'ready', actor_kind: 'staff' },
      },
    ];
    const contact = { email: 'ana@example.com', customerId: null, locale: 'es' as const };
    for (const event of types) {
      expect(eventToNotificationIntent(event as never, 's', contact)?.isMarketing).toBe(false);
    }
  });
});

describe('F5: failed sends store a code, not the provider message', () => {
  let mysql: MysqlHandle;
  let db: TestDatabase;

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
    await db.pool.query('DELETE FROM notifications');
    await db.pool.query('DELETE FROM outbox');
  });

  it('keeps no address in last_error nor in notification.failed', async () => {
    const service = createNotifyService({
      pool: db.pool,
      mailSender: { send: () => Promise.reject(new Error('550 <ana@example.com> mailbox unavailable')) },
      venueId: 'venue-1',
    });
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, variables)
       VALUES (?, 'venue-1', NULL, 'h', 'email', 'order_confirmed', 'es', 'queued', 0, NULL)`,
      [id],
    );

    const outcome = await service.deliverAfterCommit({
      id,
      venueId: 'venue-1',
      channel: 'email',
      recipient: 'ana@example.com',
      retryable: false,
      message: { to: 'ana@example.com', subject: 's', text: 't', html: 't' },
    });

    expect(outcome).toBe('failed');
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT last_error FROM notifications WHERE id = ?', [id]);
    expect(rows[0]?.['last_error']).toBe('send_failed');
    const [events] = await db.pool.query<RowDataPacket[]>(
      "SELECT payload FROM outbox WHERE type = 'notification.failed'",
    );
    expect(JSON.stringify(events)).not.toContain('ana@example.com');
    expect(JSON.stringify(events)).toContain('send_failed');
  });
});
