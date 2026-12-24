import { startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { forgetOldNotifications } from '../src/application/retention.js';

const NOW = new Date('2026-12-24T12:00:00.000Z');

let mysql: MysqlHandle;
let db: TestDatabase;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM notifications');
});

const notification = (id: string, createdAt: Date, status = 'sent') =>
  db.pool.query(
    `INSERT INTO notifications (id, venue_id, recipient_hash, channel, template, status, created_at)
     VALUES (?, 'venue-1', REPEAT('a', 64), 'email', 'order_ready', ?, ?)`,
    [id, status, createdAt],
  );

async function ids(): Promise<string[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT id FROM notifications ORDER BY id');
  return rows.map((row) => String(row['id']));
}

describe('forgetOldNotifications', () => {
  it('deletes an entry just after 90 days, not at the limit, and nothing the second time', async () => {
    await notification('over', new Date('2026-09-25T11:59:59.999Z'));
    await notification('over-failed', new Date('2026-09-25T11:59:59.999Z'), 'failed');
    await notification('at-limit', new Date('2026-09-25T12:00:00.000Z'));
    await notification('waiting', NOW, 'queued');
    expect(await forgetOldNotifications(db.pool, 90, NOW)).toEqual({ notifications: 2 });
    expect(await ids()).toEqual(['at-limit', 'waiting']);
    expect(await forgetOldNotifications(db.pool, 90, NOW)).toEqual({ notifications: 0 });
  });

  it('uses the time of the call by default', async () => {
    await notification('now', new Date());
    expect(await forgetOldNotifications(db.pool, 90)).toEqual({ notifications: 0 });
  });
});
