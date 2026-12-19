import { describe, expect, it } from 'vitest';
import { createMailSender } from '../src/adapters/providers/mail-provider.js';
import { startFakeSmtp } from './helpers/fake-smtp.js';

const message = { to: 'ana@example.test', subject: 'Hola', html: '<p>x</p>', text: 'x' };

describe('createMailSender', () => {
  it('sends through the configured host in mock mode', async () => {
    const smtp = await startFakeSmtp();
    const sender = createMailSender({
      PROVIDER_MAIL: 'mock',
      MAIL_SMTP_HOST: '127.0.0.1',
      MAIL_SMTP_PORT: smtp.port,
      MAIL_FROM: 'no-reply@barpraza.gal',
    });
    await sender.send(message);
    expect(smtp.received).toHaveLength(1);
    await smtp.close();
  });

  it('sends through the configured relay in real mode', async () => {
    const smtp = await startFakeSmtp();
    const sender = createMailSender({
      PROVIDER_MAIL: 'real',
      MAIL_SMTP_HOST: '127.0.0.1',
      MAIL_SMTP_PORT: smtp.port,
      MAIL_FROM: 'no-reply@barpraza.gal',
    });
    await sender.send(message);
    expect(smtp.received).toHaveLength(1);
    await smtp.close();
  });

  it('refuses real mode while the host is still the Mailpit default', () => {
    expect(() =>
      createMailSender({
        PROVIDER_MAIL: 'real',
        MAIL_SMTP_HOST: 'mailpit',
        MAIL_SMTP_PORT: 1025,
        MAIL_FROM: 'no-reply@barpraza.gal',
      }),
    ).toThrow('mail_real_requires_host');
  });
});
