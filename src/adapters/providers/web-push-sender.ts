import { generateRequestDetails } from 'web-push';
import type { PushSender, PushTarget } from '../../ports/push.js';

export interface WebPushConfig {
  subject: string;
  publicKey: string;
  privateKey: string;
}

const TIMEOUT_MS = 10_000;

/** Sends real Web Push messages signed with VAPID, over fetch so the local push sink can answer on plain http. Answers `gone` on 404 or 410. */
export function createWebPushSender(config: WebPushConfig): PushSender {
  const vapidDetails = { subject: config.subject, publicKey: config.publicKey, privateKey: config.privateKey };
  return {
    async send(target: PushTarget, payload: string): Promise<'sent' | 'gone'> {
      const request = generateRequestDetails(
        { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
        payload,
        { vapidDetails, TTL: 3600, urgency: 'high' },
      );
      let status: number | undefined;
      try {
        const response = await fetch(request.endpoint, {
          method: 'POST',
          headers: request.headers as Record<string, string>,
          body: new Uint8Array(request.body as Buffer),
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        status = response.status;
      } catch (error) {
        throw new Error('push_failed', { cause: error });
      }
      if (status >= 200 && status < 300) return 'sent';
      if (status === 404 || status === 410) return 'gone';
      throw new Error(`push_${String(status)}`);
    },
  };
}
