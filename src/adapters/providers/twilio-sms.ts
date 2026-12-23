import { z } from 'zod';
import type { SmsSender } from '../../ports/sms.js';

const TIMEOUT_MS = 5000;
const answerSchema = z.object({ sid: z.string().min(1) });

export interface TwilioConfig {
  url: string;
  accountSid: string;
  authToken: string;
  from: string;
  webhooksUrl: string;
}

/** The public address where Twilio sends the receipt of one notification. */
export const receiptUrl = (webhooksUrl: string, notificationId: string): string =>
  `${webhooksUrl}/sms/twilio?n=${notificationId}`;

/** Sends SMS with the Messages API of Twilio. */
export function createTwilioSender(config: TwilioConfig): SmsSender {
  return {
    async send({ to, text, notificationId }) {
      const response = await fetch(`${config.url}/2010-04-01/Accounts/${config.accountSid}/Messages.json`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}`,
        },
        body: new URLSearchParams({
          To: `+${to}`,
          From: config.from,
          Body: text,
          StatusCallback: receiptUrl(config.webhooksUrl, notificationId),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`sms_${String(response.status)}`);
      return { providerId: answerSchema.parse(await response.json()).sid };
    },
  };
}
