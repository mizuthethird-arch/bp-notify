import { withTransaction, type DbPool } from '@barpraza/service-kit';
import { safeSendError } from '../domain/error-meta.js';
import { hashRecipient } from '../domain/events.js';
import { renderTemplate } from '../domain/templates.js';
import { hasMarketingConsent } from '../infrastructure/consents.repository.js';
import { findOrderContact } from '../infrastructure/contacts.repository.js';
import {
  FIRST_SEND_GRACE_MINUTES,
  insertNotification,
  markNotificationFailed,
  markNotificationSent,
} from '../infrastructure/notifications.repository.js';
import { findTemplate } from '../infrastructure/templates.repository.js';
import type { MailSender } from '../ports/mail.js';

export type ReviewAnswer = { notification_id: string } | 'no_consent' | 'send_failed';

export interface ReviewMessagesDeps {
  pool: DbPool;
  mailSender: MailSender;
  recipientSalt: string;
}

/** Asks the customer of an order for a Google review, only when they accepted marketing. */
export function createReviewMessagesService({ pool, mailSender, recipientSalt }: ReviewMessagesDeps) {
  return {
    async send(orderId: string, reviewUrl: string): Promise<ReviewAnswer> {
      const contact = await findOrderContact(pool, orderId);
      if (!contact?.email || !contact.customerId) return 'no_consent';
      if (!(await hasMarketingConsent(pool, contact.customerId))) return 'no_consent';
      const { email, customerId, locale, venueId } = contact;
      const template = await findTemplate(pool, 'review_request', 'email', locale);
      if (!template) return 'send_failed';

      const id = await withTransaction(pool, (tx) =>
        insertNotification(tx, {
          venueId,
          customerId,
          recipientHash: hashRecipient(email, recipientSalt),
          phoneLast3: null,
          channel: 'email',
          template: 'review_request',
          locale,
          graceMinutes: FIRST_SEND_GRACE_MINUTES,
        }),
      );
      try {
        const { providerId } = await mailSender.send({ to: email, ...renderTemplate(template, { reviewUrl }) });
        await markNotificationSent(pool, id, providerId, 1);
        return { notification_id: id };
      } catch (error) {
        await withTransaction(pool, (tx) => markNotificationFailed(tx, id, 1, safeSendError(error)));
        return 'send_failed';
      }
    },
  };
}

export type ReviewMessagesService = ReturnType<typeof createReviewMessagesService>;
