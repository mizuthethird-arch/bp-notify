import type { MailSender } from '../../ports/mail.js';
import { createSmtpMailSender } from './smtp-mail.js';

export interface MailProviderConfig {
  PROVIDER_MAIL: 'mock' | 'real';
  MAIL_SMTP_HOST: string;
  MAIL_SMTP_PORT: number;
  MAIL_FROM: string;
}

const MOCK_HOST = 'mailpit';

/** Picks the mail sender: Mailpit in mock mode, a configured SMTP relay in real mode. */
export function createMailSender(config: MailProviderConfig): MailSender {
  if (config.PROVIDER_MAIL === 'real' && config.MAIL_SMTP_HOST === MOCK_HOST) {
    throw new Error('mail_real_requires_host');
  }
  return createSmtpMailSender({ host: config.MAIL_SMTP_HOST, port: config.MAIL_SMTP_PORT, from: config.MAIL_FROM });
}
