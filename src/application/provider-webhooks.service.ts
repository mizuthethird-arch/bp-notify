import { createHash } from 'node:crypto';
import { createOutbox, withTransaction, type DbPool } from '@barpraza/service-kit';
import type { ResultSetHeader } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { hashRecipient } from '../domain/events.js';
import { phoneDigits } from '../domain/phone.js';
import type { IsEnabled } from '../infrastructure/flags.js';
import {
  applyReceipt,
  findNotificationIdByProviderId,
  isRecentNotification,
  queueSmsInstead,
  type Receipt,
} from '../infrastructure/notifications.repository.js';
import { deleteOptIn, saveOptIn } from '../infrastructure/opt-ins.repository.js';

const DAY_MS = 86_400_000;
const MAX_TEXT = 1000;
const STOP_WORDS = ['baja', 'baixa', 'stop'];
const RECEIPTS: Record<string, Receipt> = {
  delivered: 'delivered',
  read: 'delivered',
  undelivered: 'failed',
  failed: 'failed',
};

export interface WhatsappMessage {
  id: string;
  from: string;
  timestamp: string;
  text?: { body: string } | undefined;
}
export interface WhatsappStatus {
  id: string;
  status: string;
  timestamp: string;
}

export interface ProviderWebhooksDeps {
  pool: DbPool;
  venueId: string;
  recipientSalt: string;
  isEnabled: IsEnabled;
  now?: () => Date;
}

/** Applies what WhatsApp and the SMS provider report: customer messages and delivery receipts. */
export function createProviderWebhooksService(deps: ProviderWebhooksDeps) {
  const now = deps.now ?? (() => new Date());
  const outbox = createOutbox({ producer: 'notify', venueId: deps.venueId });
  const isRecent = (timestamp: string) => Math.abs(now().getTime() - Number(timestamp) * 1000) <= DAY_MS;

  async function isFirstTime(tx: PoolConnection, messageId: string): Promise<boolean> {
    const key = `wa:${createHash('sha256').update(messageId).digest('hex')}`;
    const [inserted] = await tx.query<ResultSetHeader>('INSERT IGNORE INTO inbox (message_id) VALUES (?)', [key]);
    return inserted.affectedRows === 1;
  }

  async function receive(tx: PoolConnection, id: string, channel: 'whatsapp' | 'sms', status: string): Promise<void> {
    const receipt = RECEIPTS[status];
    if (receipt === undefined || !(await applyReceipt(tx, id, receipt)) || receipt === 'delivered') return;
    await outbox.enqueue(tx, 'notification.failed', { notification_id: id, channel, error: 'not_delivered' });
    if (await deps.isEnabled('channels.sms')) await queueSmsInstead(tx, id);
  }

  return {
    /** Publishes a customer message once. The customer opts in by writing and out with BAJA. */
    async onWhatsappMessage(message: WhatsappMessage): Promise<void> {
      if (!isRecent(message.timestamp) || !(await deps.isEnabled('channels.whatsapp'))) return;
      const phone = phoneDigits(message.from);
      const phoneHash = hashRecipient(phone, deps.recipientSalt);
      const text = (message.text?.body ?? '').slice(0, MAX_TEXT);
      await withTransaction(deps.pool, async (tx) => {
        if (!(await isFirstTime(tx, message.id))) return;
        if (STOP_WORDS.includes(text.trim().toLowerCase())) await deleteOptIn(tx, phoneHash);
        else await saveOptIn(tx, phoneHash);
        await outbox.enqueue(tx, 'whatsapp.message_received', {
          message_id: message.id,
          phone,
          text,
          sent_at: new Date(Number(message.timestamp) * 1000).toISOString(),
        });
      });
    },

    async onWhatsappStatus({ id: providerId, status, timestamp }: WhatsappStatus): Promise<void> {
      if (!isRecent(timestamp)) return;
      await withTransaction(deps.pool, async (tx) => {
        const id = await findNotificationIdByProviderId(tx, 'whatsapp', providerId);
        if (id !== null) await receive(tx, id, 'whatsapp', status);
      });
    },

    /** Applies the receipt of an SMS. Answers false when the notification is unknown or more than a day old. */
    async onSmsReceipt(id: string, status: string): Promise<boolean> {
      return withTransaction(deps.pool, async (tx) => {
        if (!(await isRecentNotification(tx, id, 'sms'))) return false;
        await receive(tx, id, 'sms', status);
        return true;
      });
    },
  };
}

export type ProviderWebhooksService = ReturnType<typeof createProviderWebhooksService>;
