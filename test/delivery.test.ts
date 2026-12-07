import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { runMigrations } from '@barpraza/service-kit';
import { startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSmtpMailSender } from '../src/adapters/providers/smtp-mail.js';
import { createNotifyService } from '../src/application/notify.service.js';
import { createRetryWorker } from '../src/application/retry.worker.js';
import { DEFAULT_RETRY_DELAYS_MS, nextRetryDecision } from '../src/domain/retry.js';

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
  await db.pool.query('DELETE FROM order_contacts');
  await db.pool.query('DELETE FROM outbox');
  await db.pool.query('DELETE FROM inbox');
});

function startFakeSmtp(): Promise<{ port: number; received: string[]; close: () => Promise<void> }> {
  const received: string[] = [];
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    let dataMode = false;
    let body = '';
    socket.write('220 mailpit.test ESMTP\r\n');
    socket.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (dataMode) {
        body += text;
        if (body.includes('\r\n.\r\n')) {
          dataMode = false;
          received.push(body);
          const reply = body.includes('plain-ack') ? '250 2.0.0 Ok\r\n' : '250 2.0.0 Ok: queued as smtp-msg-42\r\n';
          socket.write(reply);
        }
        return;
      }
      const cmd = text.trim().toUpperCase();
      if (cmd.startsWith('EHLO') || cmd.startsWith('MAIL FROM') || cmd.startsWith('RCPT TO')) {
        socket.write('250 Ok\r\n');
      } else if (cmd === 'DATA') {
        dataMode = true;
        socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
      } else if (cmd === 'QUIT') {
        socket.write('221 Bye\r\n');
        socket.end();
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port,
        received,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe('delivery, SMTP mail sender, and retries', () => {
  it('computes 1, 5, 30 minute retry backoff and exhausts after 3 retries', () => {
    const base = new Date('2026-12-07T12:00:00.000Z');
    expect(DEFAULT_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 1_800_000]);

    const r1 = nextRetryDecision(1, base);
    const r2 = nextRetryDecision(2, base);
    const r3 = nextRetryDecision(3, base);
    const r4 = nextRetryDecision(4, base);

    expect(r1).toEqual({ exhausted: false, delayMs: 60_000, nextRetryAt: new Date('2026-12-07T12:01:00.000Z') });
    expect(r2).toEqual({ exhausted: false, delayMs: 300_000, nextRetryAt: new Date('2026-12-07T12:05:00.000Z') });
    expect(r3).toEqual({ exhausted: false, delayMs: 1_800_000, nextRetryAt: new Date('2026-12-07T12:30:00.000Z') });
    expect(r4).toEqual({ exhausted: true });
  });

  it('sends rendered email over SMTP and logs provider_id', async () => {
    const smtp = await startFakeSmtp();
    try {
      const mailSender = createSmtpMailSender({ host: '127.0.0.1', port: smtp.port, from: 'no-reply@barpraza.gal' });
      const service = createNotifyService({ pool: db.pool, mailSender, venueId: 'venue-1' });
      const worker = createRetryWorker({
        pool: db.pool,
        notifyService: service,
        pollMs: 30_000,
        contactRetentionDays: 90,
        onError: () => undefined,
      });
      const conn = await db.pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query(
          "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-99', 'venue-1', 'ord99@example.com', null, 'es')",
        );
        await service.prepareEvent(
          {
            id: randomUUID(),
            type: 'order.status_changed',
            occurred_at: new Date().toISOString(),
            producer: 'ordering',
            venue_id: 'venue-1',
            data: { order_id: 'ord-99', from: 'preparing', to: 'ready', actor_kind: 'staff' },
          },
          conn,
        );
        await conn.commit();
      } finally {
        conn.release();
      }
      await worker.runTick();

      expect(smtp.received).toHaveLength(1);
      expect(smtp.received[0]).toContain('ord-99');

      const [rows] = await db.pool.query<RowDataPacket[]>('SELECT status, attempts, provider_id FROM notifications');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.['status']).toBe('sent');
      expect(rows[0]?.['attempts']).toBe(1);
      expect(rows[0]?.['provider_id']).toBe('smtp-msg-42');

      const plainAck = await mailSender.send({
        to: 'x@y.test',
        subject: 'plain-ack',
        html: 'plain-ack',
        text: 'plain-ack',
      });
      expect(plainAck.providerId).toBe('250 2.0.0 Ok');
    } finally {
      await smtp.close();
    }
  });

  it('retries 3 times with backoff before marking failed and emitting notification.failed to outbox', async () => {
    const fixedNow = new Date('2026-12-07T12:00:00.000Z');
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async () => {
          throw new Error('smtp_unavailable');
        },
      },
      venueId: 'venue-1',
      now: () => fixedNow,
    });

    const conn = await db.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-fail', 'venue-1', 'fail@example.com', null, 'es')",
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'order.created',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: {
            order_id: 'ord-no-email',
            number: 56,
            channel: 'pwa',
            total_cents: 800,
            pickup_at: '2026-12-07T14:00:00.000Z',
            customer_email: null,
            customer_id: null,
          },
        },
        conn,
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'order.status_changed',
          occurred_at: fixedNow.toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: { order_id: 'ord-fail', from: 'preparing', to: 'ready', actor_kind: 'staff' },
        },
        conn,
      );
      await conn.commit();
    } finally {
      conn.release();
    }

    const [initial] = await db.pool.query<RowDataPacket[]>('SELECT id, status, attempts FROM notifications');
    const id = String(initial[0]?.['id']);
    expect(initial[0]?.['status']).toBe('queued');
    expect(initial[0]?.['attempts']).toBe(0);

    const input = {
      id,
      venueId: 'venue-1',
      channel: 'email' as const,
      recipient: 'fail@example.com',
      retryable: true,
      message: { to: 'fail@example.com', subject: 's', html: 'h', text: 't' },
    };

    expect(await service.deliverAfterCommit(input)).toBe('retry');
    const [after1] = await db.pool.query<RowDataPacket[]>(
      'SELECT status, attempts, next_retry_at FROM notifications WHERE id = ?',
      [id],
    );
    expect(after1[0]?.['status']).toBe('queued');
    expect(after1[0]?.['attempts']).toBe(1);
    expect(new Date(String(after1[0]?.['next_retry_at'])).toISOString()).toBe('2026-12-07T12:01:00.000Z');
    expect(await service.deliverAfterCommit(input)).toBe('retry');
    expect(await service.deliverAfterCommit(input)).toBe('retry');
    expect(await service.deliverAfterCommit(input)).toBe('failed');

    const [finalRows] = await db.pool.query<RowDataPacket[]>(
      'SELECT status, attempts, last_error FROM notifications WHERE id = ?',
      [id],
    );
    expect(finalRows[0]?.['status']).toBe('failed');
    expect(finalRows[0]?.['attempts']).toBe(4);
    expect(finalRows[0]?.['last_error']).toBe('smtp_unavailable');

    const [outboxRows] = await db.pool.query<RowDataPacket[]>(
      "SELECT type, payload FROM outbox WHERE type = 'notification.failed'",
    );
    expect(outboxRows).toHaveLength(1);
    const payload =
      typeof outboxRows[0]?.['payload'] === 'string'
        ? JSON.parse(outboxRows[0]['payload'])
        : outboxRows[0]?.['payload'];
    expect(payload.data).toEqual({
      notification_id: id,
      channel: 'email',
      error: 'smtp_unavailable',
    });
  });

  it('rejects SMTP bad greeting, error response, and connection failure', async () => {
    const badGreetingServer = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.write('421 Service unavailable\r\n');
    });
    await new Promise<void>((resolve) => badGreetingServer.listen(0, '127.0.0.1', resolve));
    const addr1 = badGreetingServer.address();
    const port1 = typeof addr1 === 'object' && addr1 ? addr1.port : 0;

    try {
      const sender1 = createSmtpMailSender({ host: '127.0.0.1', port: port1, from: 'a@b.test' });
      await expect(sender1.send({ to: 'c@d.test', subject: 's', html: 'h', text: 't' })).rejects.toThrow(
        'smtp_greeting_421',
      );
    } finally {
      await new Promise<void>((resolve) => badGreetingServer.close(() => resolve()));
    }

    const rejectRcptServer = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.write('220 ok\r\n');
      socket.on('data', (chunk) => {
        const cmd = chunk.toString('utf8').trim().toUpperCase();
        if (cmd.startsWith('EHLO') || cmd.startsWith('MAIL FROM')) socket.write('250 Ok\r\n');
        else if (cmd.startsWith('RCPT TO')) socket.write('550 5.1.1 <echo@example.com> No such user\r\n');
      });
    });
    await new Promise<void>((resolve) => rejectRcptServer.listen(0, '127.0.0.1', resolve));
    const addr2 = rejectRcptServer.address();
    const port2 = typeof addr2 === 'object' && addr2 ? addr2.port : 0;

    try {
      const sender2 = createSmtpMailSender({ host: '127.0.0.1', port: port2, from: 'a@b.test' });
      await expect(sender2.send({ to: 'echo@example.com', subject: 's', html: 'h', text: 't' })).rejects.toThrow(
        'smtp_rcpt_550',
      );
    } finally {
      await new Promise<void>((resolve) => rejectRcptServer.close(() => resolve()));
    }

    const deadSender = createSmtpMailSender({ host: '127.0.0.1', port: 1, from: 'a@b.test' });
    await expect(deadSender.send({ to: 'c@d.test', subject: 's', html: 'h', text: 't' })).rejects.toThrow();
  });

  it('queues marketing notification without sending inline', async () => {
    const sent: string[] = [];
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async (msg) => {
          sent.push(msg.to);
          return { providerId: 'm-mkt' };
        },
      },
      venueId: 'venue-1',
    });
    const conn = await db.pool.getConnection();
    try {
      await conn.beginTransaction();
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'consent.changed',
          occurred_at: new Date().toISOString(),
          producer: 'customers',
          venue_id: 'venue-1',
          data: { customer_id: 'c-mkt-q', kind: 'marketing', granted: 'true' },
        },
        conn,
      );
      const id = await service.sendMarketingNotification(conn, {
        venueId: 'venue-1',
        customerId: 'c-mkt-q',
        recipient: 'mktq@example.com',
        channel: 'email',
        template: 'order_confirmed',
        locale: 'es',
        variables: { orderNumber: '1', pickupAt: '14:00', totalEur: '5.00' },
      });
      expect(id).toBeTypeOf('string');
      await conn.commit();
    } finally {
      conn.release();
    }
    expect(sent).toHaveLength(0);
    const [rows] = await db.pool.query<RowDataPacket[]>(
      "SELECT status FROM notifications WHERE customer_id = 'c-mkt-q'",
    );
    expect(rows[0]?.['status']).toBe('queued');
  });

  it('handles non-Error throws with default clock', async () => {
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async () => {
          throw 'raw_failure';
        },
      },
      venueId: 'venue-1',
    });
    const conn = await db.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-fail', 'venue-1', 'fail@example.com', null, 'es')",
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'order.created',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: {
            order_id: 'ord-raw',
            number: 7,
            channel: 'pwa',
            total_cents: 500,
            pickup_at: new Date().toISOString(),
            customer_email: 'raw@example.com',
          },
        },
        conn,
      );
      await conn.commit();
    } finally {
      conn.release();
    }
    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });
    await worker.runTick();
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT last_error FROM notifications');
    expect(rows[0]?.['last_error']).toBe('raw_failure');
  });

  it('uses stored order_contacts and locale for ready and cancelled, escapes hostile reason, and skips unknown orders', async () => {
    const sent: Array<{ to: string; subject: string; html: string }> = [];
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async (msg) => {
          sent.push({ to: msg.to, subject: msg.subject, html: msg.html });
          return { providerId: 'm-1' };
        },
      },
      venueId: 'venue-1',
    });

    const conn = await db.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-fail', 'venue-1', 'fail@example.com', null, 'es')",
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'order.created',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: {
            order_id: 'ord-gl-1',
            number: 55,
            channel: 'pwa',
            total_cents: 1200,
            pickup_at: '2026-12-07T14:00:00.000Z',
            customer_email: 'real-user@example.com',
            customer_id: 'cust-gl-1',
            locale: 'gl',
          },
        },
        conn,
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'order.created',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: {
            order_id: 'ord-no-email',
            number: 56,
            channel: 'pwa',
            total_cents: 800,
            pickup_at: '2026-12-07T14:00:00.000Z',
            customer_email: null,
            customer_id: null,
          },
        },
        conn,
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'order.status_changed',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: { order_id: 'ord-gl-1', from: 'preparing', to: 'ready', actor_kind: 'staff' },
        },
        conn,
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'order.cancelled',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: { order_id: 'ord-gl-1', reason: '<script>x</script>\r\nBcc: evil@test', cancelled_by: 'staff-1' },
        },
        conn,
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'order.created',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: {
            order_id: 'ord-no-email',
            number: 56,
            channel: 'pwa',
            total_cents: 800,
            pickup_at: '2026-12-07T14:00:00.000Z',
            customer_email: null,
            customer_id: null,
          },
        },
        conn,
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'order.status_changed',
          occurred_at: new Date().toISOString(),
          producer: 'ordering',
          venue_id: 'venue-1',
          data: { order_id: 'ord-unknown', from: 'preparing', to: 'ready', actor_kind: 'staff' },
        },
        conn,
      );
      await conn.commit();
    } finally {
      conn.release();
    }
    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });
    await worker.runTick();

    expect(sent).toHaveLength(3);
    expect(sent.every((m) => m.to === 'real-user@example.com')).toBe(true);
    expect(sent[0]?.subject).toBe('Pedido #55 confirmado');
    expect(sent[1]?.subject).toBe('O teu pedido está listo para recoller');
    expect(sent[2]?.html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(sent[2]?.subject).not.toMatch(/[\r\n]/);

    const [rows] = await db.pool.query<RowDataPacket[]>(
      'SELECT status, last_error, recipient_hash FROM notifications ORDER BY created_at ASC',
    );
    expect(rows.some((r) => r['status'] === 'skipped' && r['last_error'] === 'no_contact')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('real-user@example.com');
  });

  it('sends customer.export_ready without storing export_url and deletes order_contacts on erasure', async () => {
    const sent: Array<{ to: string; subject: string; html: string }> = [];
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async (msg) => {
          sent.push({ to: msg.to, subject: msg.subject, html: msg.html });
          return { providerId: 'm-exp' };
        },
      },
      venueId: 'venue-1',
    });

    const conn = await db.pool.getConnection();
    try {
      await conn.beginTransaction();
      await db.pool.query(
        "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-e1', 'venue-1', 'del@example.com', 'cust-del', 'es')",
      );
      const job = await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'customer.export_ready',
          occurred_at: new Date().toISOString(),
          producer: 'customers',
          venue_id: 'venue-1',
          data: {
            customer_id: 'cust-del',
            email: 'del@example.com',
            export_url: 'https://exports.barpraza.gal/secret-xyz',
            expires_at: '2026-12-08T12:00:00.000Z',
            locale: 'gl',
          },
        },
        conn,
      );
      await service.prepareEvent(
        {
          id: randomUUID(),
          type: 'customer.erasure_requested',
          occurred_at: new Date().toISOString(),
          producer: 'customers',
          venue_id: 'venue-1',
          data: { customer_id: 'cust-del', request_id: 'req-del', due_at: new Date().toISOString() },
        },
        conn,
      );
      await conn.commit();
      if (job) await service.deliverAfterCommit(job);
    } finally {
      conn.release();
    }

    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe('A túa exportación de datos');
    expect(sent[0]?.html).toContain('https://exports.barpraza.gal/secret-xyz');

    const [nRows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM notifications');
    expect(JSON.stringify(nRows)).not.toContain('secret-xyz');
    const [cRows] = await db.pool.query<RowDataPacket[]>("SELECT * FROM order_contacts WHERE customer_id = 'cust-del'");
    expect(cRows).toHaveLength(0);
  });
});
