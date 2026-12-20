import { sendNotification } from 'web-push';
import type { PushSender, PushTarget } from '../../ports/push.js';

export interface WebPushConfig {
  subject: string;
  publicKey: string;
  privateKey: string;
}

/** Sends real Web Push messages signed with VAPID. Answers `gone` when the push service says 404 or 410. */
export function createWebPushSender(config: WebPushConfig): PushSender {
  const vapidDetails = { subject: config.subject, publicKey: config.publicKey, privateKey: config.privateKey };
  return {
    async send(target: PushTarget, payload: string): Promise<'sent' | 'gone'> {
      try {
        await sendNotification(
          { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
          payload,
          { vapidDetails, TTL: 3600, urgency: 'high', timeout: 10_000 },
        );
        return 'sent';
      } catch (error) {
        const status = (error as { statusCode?: unknown }).statusCode;
        if (status === 404 || status === 410) return 'gone';
        throw new Error(`push_${typeof status === 'number' ? String(status) : 'failed'}`, { cause: error });
      }
    },
  };
}
