import { z } from 'zod';
import type { WhatsappSender } from '../../ports/whatsapp.js';

const TIMEOUT_MS = 5000;
const answerSchema = z.object({ messages: z.array(z.object({ id: z.string().min(1) })).min(1) });

/** Sends texts with the WhatsApp Cloud API; url ends in the id of the sending phone. */
export function createWhatsappSender(config: { url: string; token: string }): WhatsappSender {
  return {
    async send({ to, text }) {
      const response = await fetch(`${config.url}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: to.replace(/\D/g, ''),
          type: 'text',
          text: { body: text },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`whatsapp_${String(response.status)}`);
      const [message] = answerSchema.parse(await response.json()).messages;
      return { providerId: String(message?.id) };
    },
  };
}
