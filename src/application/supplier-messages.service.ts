import { withTransaction, type DbPool } from '@barpraza/service-kit';
import { safeSendError } from '../domain/error-meta.js';
import { extractPhoneLast3, hashRecipient } from '../domain/events.js';
import { escapeHtml } from '../domain/templates.js';
import {
  FIRST_SEND_GRACE_MINUTES,
  insertNotification,
  markNotificationFailed,
  markNotificationSent,
} from '../infrastructure/notifications.repository.js';
import type { MailSender } from '../ports/mail.js';
import type { WhatsappSender } from '../ports/whatsapp.js';

export interface SupplierMessage {
  channel: 'email' | 'whatsapp';
  to: string;
  subject: string;
  text: string;
}

export interface SupplierMessagesDeps {
  pool: DbPool;
  mailSender: MailSender;
  whatsappSender: WhatsappSender;
  venueId: string;
  recipientSalt: string;
}

/** Sends one message to a supplier and logs it without its text or address. Answers null when the provider refuses it. */
export function createSupplierMessagesService(deps: SupplierMessagesDeps) {
  const deliver = ({ channel, to, subject, text }: SupplierMessage) =>
    channel === 'whatsapp'
      ? deps.whatsappSender.send({ to, text })
      : deps.mailSender.send({ to, subject, text, html: `<p>${escapeHtml(text).replace(/\r?\n/g, '<br>')}</p>` });

  return {
    async send(message: SupplierMessage): Promise<{ notification_id: string } | null> {
      const id = await withTransaction(deps.pool, (tx) =>
        insertNotification(tx, {
          venueId: deps.venueId,
          customerId: null,
          recipientHash: hashRecipient(message.to, deps.recipientSalt),
          phoneLast3: extractPhoneLast3(message.channel, message.to),
          channel: message.channel,
          template: 'supplier_message',
          locale: 'es',
          graceMinutes: FIRST_SEND_GRACE_MINUTES,
        }),
      );
      try {
        const { providerId } = await deliver(message);
        await markNotificationSent(deps.pool, id, providerId, 1);
        return { notification_id: id };
      } catch (error) {
        await withTransaction(deps.pool, (tx) => markNotificationFailed(tx, id, 1, safeSendError(error)));
        return null;
      }
    },
  };
}
