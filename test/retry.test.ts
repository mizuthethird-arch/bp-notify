import { randomUUID } from 'node:crypto';
import { runMigrations } from '@barpraza/service-kit';
import { startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotifyService } from '../src/application/notify.service.js';
import { createRetryWorker } from '../src/application/retry.worker.js';
import type { MailMessage } from '../src/ports/mail.js';
import { trackOrder } from './helpers/track-order.js';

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

describe('retry worker (T210)', () => {
  it('re-sends a due queued row once and leaves future rows untouched', async () => {
    const sent: MailMessage[] = [];
    const fixedNow = new Date('2026-12-07T12:00:00.000Z');
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async (msg) => {
          sent.push(msg);
          return { providerId: 'retry-ok-1' };
        },
      },
      venueId: 'venue-1',
      now: () => fixedNow,
    });

    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-due', 'venue-1', 'due@example.com', 'c-1', 'gl')",
    );
    await trackOrder(db.pool, 'ord-due');
    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-future', 'venue-1', 'future@example.com', 'c-2', 'es')",
    );
    await trackOrder(db.pool, 'ord-future');
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES (?, 'venue-1', 'c-1', REPEAT('a', 64), 'email', 'order_ready', 'gl', 'queued', 1, DATE_SUB(NOW(), INTERVAL 1 MINUTE), ?)`,
      ['n-due', JSON.stringify({ orderId: 'ord-due' })],
    );
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES (?, 'venue-1', 'c-2', REPEAT('b', 64), 'email', 'order_ready', 'es', 'queued', 1, DATE_ADD(NOW(), INTERVAL 10 MINUTE), ?)`,
      ['n-future', JSON.stringify({ orderId: 'ord-future' })],
    );

    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });

    await worker.runTick();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe('due@example.com');
    const [rows] = await db.pool.query<RowDataPacket[]>(
      'SELECT id, status, attempts, provider_id FROM notifications ORDER BY id',
    );
    expect(rows).toEqual([
      { id: 'n-due', status: 'sent', attempts: 2, provider_id: 'retry-ok-1' },
      { id: 'n-future', status: 'queued', attempts: 1, provider_id: null },
    ]);
  });

  it('two concurrent workers send a due row only once via FOR UPDATE SKIP LOCKED', async () => {
    const sent: string[] = [];
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async (msg) => {
          await new Promise((r) => setTimeout(r, 80));
          sent.push(msg.to);
          return { providerId: 'p-lock' };
        },
      },
      venueId: 'venue-1',
    });

    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-lock', 'venue-1', 'lock@example.com', null, 'es')",
    );
    await trackOrder(db.pool, 'ord-lock');
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES ('n-lock', 'venue-1', null, REPEAT('c', 64), 'email', 'order_ready', 'es', 'queued', 1, DATE_SUB(NOW(), INTERVAL 1 MINUTE), ?)`,
      [JSON.stringify({ orderId: 'ord-lock' })],
    );

    const w1 = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });
    const w2 = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });

    await Promise.all([w1.runTick(), w2.runTick()]);
    expect(sent).toEqual(['lock@example.com']);
  });

  it('marks failed with notification.failed after 3 retries and handles contact_missing', async () => {
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async () => {
          throw new Error('smtp_down');
        },
      },
      venueId: 'venue-1',
    });

    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-3x', 'venue-1', '3x@example.com', null, 'es')",
    );
    await trackOrder(db.pool, 'ord-3x');
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES ('n-3x', 'venue-1', null, REPEAT('d', 64), 'email', 'order_ready', 'es', 'queued', 3, DATE_SUB(NOW(), INTERVAL 1 MINUTE), ?)`,
      [JSON.stringify({ orderId: 'ord-3x' })],
    );
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES ('n-nocontact', 'venue-1', null, REPEAT('e', 64), 'email', 'order_ready', 'es', 'queued', 1, DATE_SUB(NOW(), INTERVAL 1 MINUTE), ?)`,
      [JSON.stringify({ orderId: 'ord-gone' })],
    );
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES ('n-novars', 'venue-1', 'c-exp', REPEAT('z', 64), 'email', 'data_export', 'es', 'queued', 1, DATE_SUB(NOW(), INTERVAL 1 MINUTE), NULL)`,
    );

    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });
    await worker.runTick();

    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT id, status, last_error FROM notifications ORDER BY id');
    expect(rows).toEqual([
      { id: 'n-3x', status: 'failed', last_error: 'smtp_down' },
      { id: 'n-nocontact', status: 'failed', last_error: 'contact_missing' },
      { id: 'n-novars', status: 'failed', last_error: 'not_retryable' },
    ]);

    const [outbox] = await db.pool.query<RowDataPacket[]>(
      "SELECT type, payload FROM outbox WHERE type = 'notification.failed'",
    );
    expect(outbox).toHaveLength(3);
    expect(JSON.stringify(outbox)).not.toContain('3x@example.com');
  });

  it('purges order_contacts older than 90 days and keeps newer ones', async () => {
    const service = createNotifyService({
      pool: db.pool,
      mailSender: { send: async () => ({ providerId: 'ok' }) },
      venueId: 'venue-1',
    });

    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale, created_at) VALUES ('old-1', 'venue-1', 'old@example.com', null, 'es', DATE_SUB(NOW(), INTERVAL 91 DAY))",
    );
    await trackOrder(db.pool, 'old-1');
    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale, created_at) VALUES ('new-1', 'venue-1', 'new@example.com', null, 'es', DATE_SUB(NOW(), INTERVAL 10 DAY))",
    );
    await trackOrder(db.pool, 'new-1');

    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });
    await worker.runTick();

    const [contacts] = await db.pool.query<RowDataPacket[]>('SELECT order_id FROM order_contacts');
    expect(contacts).toEqual([{ order_id: 'new-1' }]);
  });

  it('commits inbox and queued notification when send throws, and recovers crashed queued row', async () => {
    let fail = true;
    const sent: string[] = [];
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async (msg) => {
          if (fail) throw new Error('transient');
          sent.push(msg.to);
          return { providerId: 'recovered-1' };
        },
      },
      venueId: 'venue-1',
    });

    const event = {
      id: randomUUID(),
      type: 'order.created' as const,
      occurred_at: new Date().toISOString(),
      producer: 'ordering' as const,
      venue_id: 'venue-1',
      data: {
        order_id: 'ord-crash',
        number: 99,
        channel: 'pwa',
        total_cents: 900,
        pickup_at: '2026-12-07T14:00:00.000Z',
        customer_email: 'crash@example.com',
        customer_id: null,
        locale: 'es' as const,
      },
    };

    const conn = await db.pool.getConnection();
    try {
      await conn.beginTransaction();
      const job = await service.prepareEvent(event, conn);
      await conn.commit();
      if (job) await service.deliverAfterCommit(job);
    } finally {
      conn.release();
    }

    const [queued] = await db.pool.query<RowDataPacket[]>('SELECT status, next_retry_at FROM notifications');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.['status']).toBe('queued');
    expect(queued[0]?.['next_retry_at']).not.toBeNull();

    fail = false;
    await db.pool.query('UPDATE notifications SET next_retry_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE)');
    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });
    await worker.runTick();

    expect(sent).toEqual(['crash@example.com']);
  });

  it('starts interval polling, calls onError on tick failure, stops cleanly, and handles non-Error throws and missing templates', async () => {
    const errors: unknown[] = [];
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async () => {
          await new Promise((r) => setTimeout(r, 40));
          throw 'string_send_error';
        },
      },
      venueId: 'venue-1',
    });

    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-str', 'venue-1', 'str@example.com', null, 'es')",
    );
    await trackOrder(db.pool, 'ord-str');
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES ('n-str', 'venue-1', null, REPEAT('f', 64), 'email', 'order_ready', 'es', 'queued', 0, DATE_SUB(NOW(), INTERVAL 1 MINUTE), ?)`,
      [JSON.stringify({ orderId: 'ord-str' })],
    );
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES ('n-notpl-exp', 'venue-1', 'c-exp', REPEAT('h', 64), 'email', 'missing_tpl', 'es', 'queued', 0, DATE_SUB(NOW(), INTERVAL 1 MINUTE), NULL)`,
    );
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES ('n-notpl', 'venue-1', null, REPEAT('g', 64), 'email', 'missing_tpl', 'es', 'queued', 0, DATE_SUB(NOW(), INTERVAL 1 MINUTE), ?)`,
      [JSON.stringify({ orderId: 'ord-str' })],
    );

    const w = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 10,
      contactRetentionDays: 90,
      venueId: 'venue-1',
      onError: (err) => errors.push(err),
    });
    w.start();
    w.start();
    await vi.waitFor(async () => {
      const [rows] = await db.pool.query<RowDataPacket[]>("SELECT last_error FROM notifications WHERE id = 'n-str'");
      expect(rows[0]?.['last_error']).toBe('string_send_error');
    });
    await vi.waitFor(async () => {
      const [notpl] = await db.pool.query<RowDataPacket[]>(
        "SELECT status, last_error FROM notifications WHERE id = 'n-notpl'",
      );
      expect(notpl[0]).toEqual({ status: 'failed', last_error: 'template_missing' });
    });
    const [notplExp] = await db.pool.query<RowDataPacket[]>(
      "SELECT status, last_error FROM notifications WHERE id = 'n-notpl-exp'",
    );
    expect(notplExp[0]).toEqual({ status: 'failed', last_error: 'template_missing' });
    await w.stop();
    await w.stop();

    const brokenPool = {
      query: async () => {
        throw new Error('tick_fail');
      },
    } as unknown as typeof db.pool;
    const wFail = createRetryWorker({
      pool: brokenPool,
      notifyService: service,
      pollMs: 20,
      contactRetentionDays: 90,
      onError: (err) => errors.push(err),
    });
    wFail.start();
    await new Promise((r) => setTimeout(r, 60));
    await wFail.stop();
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });
});
