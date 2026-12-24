import { randomUUID } from 'node:crypto';
import { createBroker, createLogger, runMigrations, type Broker } from '@barpraza/service-kit';
import { startMysql, type MysqlHandle, type RabbitHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotifyService } from '../src/application/notify.service.js';
import { createRetryWorker } from '../src/application/retry.worker.js';
import { startNotifyConsumer } from '../src/consumers/notify.consumer.js';
import { startOwnRabbit } from './helpers/own-rabbit.js';
import { trackOrder } from './helpers/track-order.js';

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;

beforeAll(async () => {
  mysql = await startMysql();
  rabbit = await startOwnRabbit();
  db = await mysql.createDatabase();
  await runMigrations(db.pool, 'migrations');
  broker = createBroker(rabbit.url, { declareExchanges: true });
});

afterAll(async () => {
  await broker?.close();
  await db?.drop();
  await rabbit?.stop();
  await mysql?.stop();
});

beforeEach(async () => {
  await db.pool.query('DELETE FROM notifications');
  await db.pool.query('DELETE FROM order_contacts');
  await db.pool.query('DELETE FROM customer_consents');
  await db.pool.query('DELETE FROM outbox');
  await db.pool.query('DELETE FROM inbox');
});

describe('crash window, non-retryable, template_missing, and secrecy (R1-R4, F2, F5)', () => {
  it('inserts order row due at once (next_retry_at ~ NOW) and delivers on worker tick', async () => {
    const sent: string[] = [];
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async (msg) => {
          sent.push(msg.to);
          return { providerId: 'grace-ok' };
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
        order_id: 'ord-grace-1',
        number: 201,
        channel: 'pwa',
        total_cents: 1100,
        pickup_at: '2026-12-07T15:00:00.000Z',
        customer_email: 'grace@example.com',
        customer_id: null,
        locale: 'gl' as const,
      },
    };

    const conn = await db.pool.getConnection();
    try {
      await conn.beginTransaction();
      const job = await service.prepareEvent(event, conn);
      expect(job).toBeNull();
      await conn.commit();
    } finally {
      conn.release();
    }

    const [inserted] = await db.pool.query<RowDataPacket[]>(
      'SELECT status, next_retry_at, TIMESTAMPDIFF(SECOND, NOW(3), next_retry_at) AS seconds_ahead FROM notifications',
    );
    expect(inserted[0]?.['status']).toBe('queued');
    expect(inserted[0]?.['next_retry_at']).not.toBeNull();
    expect(Number(inserted[0]?.['seconds_ahead'])).toBeLessThanOrEqual(5);
    expect(sent).toHaveLength(0);

    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });

    await worker.runTick();

    expect(sent).toEqual(['grace@example.com']);
    const [after] = await db.pool.query<RowDataPacket[]>('SELECT status, next_retry_at FROM notifications');
    expect(after[0]?.['status']).toBe('sent');
    expect(after[0]?.['next_retry_at']).toBeNull();
  });

  it('fails customer.export_ready on first send failure and marks crash-window export as not_retryable', async () => {
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async () => {
          throw new Error('smtp_rejected');
        },
      },
      venueId: 'venue-1',
    });

    const exportEvent = {
      id: randomUUID(),
      type: 'customer.export_ready' as const,
      occurred_at: new Date().toISOString(),
      producer: 'customers' as const,
      venue_id: 'venue-1',
      data: {
        customer_id: 'cust-exp-fail',
        email: 'exp-fail@example.com',
        export_url: 'https://exports.barpraza.gal/secret-fail-url',
        expires_at: '2026-12-08T12:00:00.000Z',
        locale: 'es' as const,
      },
    };

    const conn = await db.pool.getConnection();
    try {
      await conn.beginTransaction();
      const job = await service.prepareEvent(exportEvent, conn);
      await conn.commit();
      if (job) await service.deliverAfterCommit(job);
    } finally {
      conn.release();
    }

    const [expRows] = await db.pool.query<RowDataPacket[]>(
      "SELECT status, attempts, next_retry_at, last_error FROM notifications WHERE template = 'data_export'",
    );
    expect(expRows).toHaveLength(1);
    expect(expRows[0]?.['status']).toBe('failed');
    expect(expRows[0]?.['attempts']).toBe(1);
    expect(expRows[0]?.['next_retry_at']).toBeNull();
    expect(expRows[0]?.['last_error']).toBe('smtp_rejected');

    const conn3 = await db.pool.getConnection();
    try {
      await conn3.beginTransaction();
      await service.prepareEvent({ ...exportEvent, id: randomUUID() }, conn3);
      await conn3.commit();
    } finally {
      conn3.release();
    }

    await db.pool.query(
      "UPDATE notifications SET next_retry_at = DATE_SUB(NOW(3), INTERVAL 1 SECOND) WHERE status = 'queued'",
    );
    const worker = createRetryWorker({
      pool: db.pool,
      notifyService: service,
      pollMs: 30_000,
      contactRetentionDays: 90,
      onError: () => undefined,
    });
    await worker.runTick();

    const [crashExpRows] = await db.pool.query<RowDataPacket[]>(
      "SELECT status, last_error FROM notifications WHERE last_error = 'not_retryable'",
    );
    expect(crashExpRows).toHaveLength(1);
    expect(crashExpRows[0]?.['status']).toBe('failed');

    const [outbox] = await db.pool.query<RowDataPacket[]>("SELECT id FROM outbox WHERE type = 'notification.failed'");
    expect(outbox).toHaveLength(2);
  });

  it('does not send an export mail when its template is missing, and fails the row as template_missing', async () => {
    const sent: string[] = [];
    const service = createNotifyService({
      pool: db.pool,
      mailSender: {
        send: async (msg) => {
          sent.push(msg.to);
          return { providerId: 'never' };
        },
      },
      venueId: 'venue-1',
    });
    await db.pool.query("DELETE FROM notification_templates WHERE `key` = 'data_export' AND locale = 'es'");

    try {
      const conn = await db.pool.getConnection();
      let job: Awaited<ReturnType<typeof service.prepareEvent>> = null;
      try {
        await conn.beginTransaction();
        job = await service.prepareEvent(
          {
            id: randomUUID(),
            type: 'customer.export_ready' as const,
            occurred_at: new Date().toISOString(),
            producer: 'customers' as const,
            venue_id: 'venue-1',
            data: {
              customer_id: 'cust-tpl',
              email: 'tpl@example.com',
              export_url: 'https://exports.barpraza.gal/tpl-secret',
              expires_at: '2026-12-08T12:00:00.000Z',
              locale: 'es' as const,
            },
          },
          conn,
        );
        await conn.commit();
      } finally {
        conn.release();
      }
      expect(job).toBeNull();
      expect(sent).toHaveLength(0);

      await db.pool.query(
        "UPDATE notifications SET next_retry_at = DATE_SUB(NOW(3), INTERVAL 1 SECOND) WHERE customer_id = 'cust-tpl'",
      );
      const worker = createRetryWorker({
        pool: db.pool,
        notifyService: service,
        pollMs: 30_000,
        contactRetentionDays: 90,
        onError: () => undefined,
      });
      await worker.runTick();

      const [rows] = await db.pool.query<RowDataPacket[]>(
        "SELECT status, last_error FROM notifications WHERE customer_id = 'cust-tpl'",
      );
      expect(rows[0]).toEqual({ status: 'failed', last_error: 'template_missing' });
      expect(sent).toHaveLength(0);
    } finally {
      await db.pool.query(
        "INSERT INTO notification_templates (`key`, channel, locale, subject, body) VALUES ('data_export', 'email', 'es', 'Tu exportación de datos', '<p>Tu exportación de datos personales está disponible aquí: {{exportUrl}}</p>')",
      );
    }
  });

  it('marks row failed with template_missing and stops claiming it when template is deleted', async () => {
    const service = createNotifyService({
      pool: db.pool,
      mailSender: { send: async () => ({ providerId: 'ok' }) },
      venueId: 'venue-1',
    });

    await db.pool.query(
      "INSERT INTO order_contacts (order_id, venue_id, email, customer_id, locale) VALUES ('ord-notpl', 'venue-1', 'notpl@example.com', null, 'es')",
    );
    await trackOrder(db.pool, 'ord-notpl');
    await db.pool.query(
      `INSERT INTO notifications (id, venue_id, customer_id, recipient_hash, channel, template, locale, status, attempts, next_retry_at, variables)
       VALUES ('n-tpl-gone', 'venue-1', null, REPEAT('t', 64), 'email', 'order_ready', 'es', 'queued', 0, DATE_SUB(NOW(3), INTERVAL 1 SECOND), ?)`,
      [JSON.stringify({ orderId: 'ord-notpl' })],
    );
    await db.pool.query("DELETE FROM notification_templates WHERE `key` = 'order_ready' AND locale = 'es'");

    try {
      const worker = createRetryWorker({
        pool: db.pool,
        notifyService: service,
        pollMs: 30_000,
        contactRetentionDays: 90,
        onError: () => undefined,
      });

      await worker.runTick();
      const [rows] = await db.pool.query<RowDataPacket[]>(
        "SELECT status, last_error, next_retry_at FROM notifications WHERE id = 'n-tpl-gone'",
      );
      expect(rows[0]).toEqual({ status: 'failed', last_error: 'template_missing', next_retry_at: null });

      const [outbox] = await db.pool.query<RowDataPacket[]>(
        "SELECT type FROM outbox WHERE type = 'notification.failed'",
      );
      expect(outbox).toHaveLength(1);

      await worker.runTick();
      const [outboxAfter] = await db.pool.query<RowDataPacket[]>(
        "SELECT type FROM outbox WHERE type = 'notification.failed'",
      );
      expect(outboxAfter).toHaveLength(1);
    } finally {
      await db.pool.query(
        "INSERT INTO notification_templates (`key`, channel, locale, subject, body) VALUES ('order_ready', 'email', 'es', 'Tu pedido está listo para recoger', '<p>Tu pedido {{orderId}} ya está listo en Bar Praza.</p>')",
      );
    }
  });

  it('never leaks export_url to consumer logger, notifications table, or outbox on success or failure', async () => {
    const logLines: string[] = [];
    const baseLogger = createLogger('info');
    const spyLogger = {
      ...baseLogger,
      info: vi.fn((...args: unknown[]) => logLines.push(JSON.stringify(args))),
      warn: vi.fn((...args: unknown[]) => logLines.push(JSON.stringify(args))),
      error: vi.fn((...args: unknown[]) => logLines.push(JSON.stringify(args))),
      debug: vi.fn((...args: unknown[]) => logLines.push(JSON.stringify(args))),
    } as unknown as ReturnType<typeof createLogger>;

    let failSend = false;
    const consumer = await startNotifyConsumer({
      broker,
      pool: db.pool,
      logger: spyLogger,
      mailSender: {
        send: async () => {
          if (failSend) throw new Error('mail_down');
          return { providerId: 'ok-sec' };
        },
      },
      venueId: 'venue-1',
    });

    try {
      const secretUrl = 'https://exports.barpraza.gal/top-secret-export-999';
      const ch = await broker.confirmChannel();
      const publishExport = (id: string) => {
        ch.publish(
          'bp.events',
          'customer.export_ready',
          Buffer.from(
            JSON.stringify({
              id,
              type: 'customer.export_ready',
              occurred_at: new Date().toISOString(),
              producer: 'customers',
              venue_id: 'venue-1',
              data: {
                customer_id: 'cust-sec',
                email: 'sec@example.com',
                export_url: secretUrl,
                expires_at: '2026-12-08T12:00:00.000Z',
                locale: 'gl',
              },
            }),
          ),
          { persistent: true, messageId: id, contentType: 'application/json' },
        );
      };

      publishExport(randomUUID());
      await ch.waitForConfirms();
      await vi.waitFor(async () => {
        const [rows] = await db.pool.query<RowDataPacket[]>(
          "SELECT status, attempts, provider_id FROM notifications WHERE status = 'sent'",
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]).toEqual({ status: 'sent', attempts: 1, provider_id: 'ok-sec' });
      });

      failSend = true;
      publishExport(randomUUID());
      await ch.waitForConfirms();
      await vi.waitFor(async () => {
        const [rows] = await db.pool.query<RowDataPacket[]>("SELECT status FROM notifications WHERE status = 'failed'");
        expect(rows).toHaveLength(1);
      });
      await ch.close();

      const [nRows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM notifications');
      const [oRows] = await db.pool.query<RowDataPacket[]>("SELECT * FROM outbox WHERE type = 'notification.failed'");
      expect(logLines.join(' ')).not.toContain(secretUrl);
      expect(JSON.stringify(nRows)).not.toContain(secretUrl);
      expect(JSON.stringify(oRows)).not.toContain(secretUrl);
    } finally {
      await consumer.stop();
    }
  });
});
