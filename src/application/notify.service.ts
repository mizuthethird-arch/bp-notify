import type { EventEnvelope } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import { eventToNotificationIntent } from '../domain/events.js';
import { insertNotification } from '../infrastructure/notifications.repository.js';
import type { MailSender } from '../ports/mail.js';

export interface NotifyServiceDeps {
  mailSender: MailSender;
  recipientSalt?: string;
}

/** Handles consumed domain events inside the inbox transaction. */
export function createNotifyService(deps: NotifyServiceDeps) {
  return {
    async handleEvent(event: EventEnvelope, tx: PoolConnection): Promise<void> {
      const intent = eventToNotificationIntent(event, deps.recipientSalt ?? '');
      if (!intent) return;
      await insertNotification(tx, {
        venueId: intent.venueId,
        customerId: intent.customerId,
        recipientHash: intent.recipientHash,
        phoneLast3: intent.phoneLast3,
        channel: intent.channel,
        template: intent.template,
        locale: intent.locale,
      });
    },
  };
}
