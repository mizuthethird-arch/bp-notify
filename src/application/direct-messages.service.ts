import { withTransaction, type DbPool } from '@barpraza/service-kit';
import { safeSendError } from '../domain/error-meta.js';
import { extractPhoneLast3, hashRecipient, type Locale } from '../domain/events.js';
import type { MessageName } from '../domain/message-texts.js';
import { renderMessage, type RenderedMessage } from '../domain/messages.js';
import { phoneDigits } from '../domain/phone.js';
import {
  FIRST_SEND_GRACE_MINUTES,
  insertNotification,
  markNotificationFailed,
  markNotificationSent,
} from '../infrastructure/notifications.repository.js';
import type { MailSender } from '../ports/mail.js';
import type { SmsSender } from '../ports/sms.js';
import type { PushService } from './push.service.js';

export interface DirectMessage {
  template: MessageName;
  channel: 'email' | 'sms' | 'push';
  /** An email address, a phone or, for a push, the id of the customer. */
  to: string;
  locale: Locale;
  variables: Record<string, string>;
}

export type DirectAnswer = { notification_id: string } | 'invalid' | 'no_device' | 'send_failed';

export interface DirectMessagesDeps {
  pool: DbPool;
  mailSender: MailSender;
  smsSender: SmsSender;
  push: Pick<PushService, 'notifyCustomer'>;
  venueId: string;
  recipientSalt: string;
}

/** Sends the messages other services ask for, at once and only once. The log keeps neither the variables nor the address. */
export function createDirectMessagesService(deps: DirectMessagesDeps) {
  async function deliver(id: string, message: DirectMessage, rendered: RenderedMessage): Promise<string> {
    const { channel, to } = message;
    if (channel === 'email') return (await deps.mailSender.send({ to, ...rendered })).providerId;
    if (channel === 'sms') {
      return (await deps.smsSender.send({ to: phoneDigits(to), text: rendered.text, notificationId: id })).providerId;
    }
    const url = String(message.variables['url']);
    const { sent } = await deps.push.notifyCustomer(to, { body: rendered.text, url, tag: message.template });
    if (sent === 0) throw new Error('no_device');
    return 'web-push';
  }

  return {
    async send(message: DirectMessage): Promise<DirectAnswer> {
      const { template, channel, to, locale, variables } = message;
      const rendered = renderMessage(template, channel, locale, variables);
      if (rendered === null) return 'invalid';

      const id = await withTransaction(deps.pool, (tx) =>
        insertNotification(tx, {
          venueId: deps.venueId,
          customerId: channel === 'push' ? to : null,
          recipientHash: hashRecipient(channel === 'sms' ? phoneDigits(to) : to, deps.recipientSalt),
          phoneLast3: extractPhoneLast3(channel, to),
          channel,
          template,
          locale,
          graceMinutes: FIRST_SEND_GRACE_MINUTES,
        }),
      );
      try {
        await markNotificationSent(deps.pool, id, await deliver(id, message, rendered), 1);
        return { notification_id: id };
      } catch (error) {
        const reason = safeSendError(error);
        await withTransaction(deps.pool, (tx) => markNotificationFailed(tx, id, 1, reason));
        return reason === 'no_device' ? 'no_device' : 'send_failed';
      }
    },
  };
}

export type DirectMessagesService = ReturnType<typeof createDirectMessagesService>;
