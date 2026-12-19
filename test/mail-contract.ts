import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MailSender } from '../src/ports/mail.js';

export interface MailContractTarget {
  sender: MailSender;
  delivered: () => Promise<string[]>;
  rejectedAddress?: string;
  stop: () => Promise<void>;
}

const message = {
  to: 'ana@example.test',
  subject: 'Tu pedido #45',
  html: '<p>html-body-45</p>',
  text: 'text-body-45',
};

/** Defines the behaviour every mail provider adapter must keep, so the same cases can run against a sandbox. */
export function describeMailContract(name: string, start: () => Promise<MailContractTarget>): void {
  describe(`mail contract: ${name}`, () => {
    let target: MailContractTarget;

    beforeAll(async () => {
      target = await start();
    });

    afterAll(async () => {
      await target?.stop();
    });

    it('returns a provider id after the provider accepts the message', async () => {
      const result = await target.sender.send(message);
      expect(result.providerId.length).toBeGreaterThan(0);
    });

    it('delivers recipient, subject, text and html', async () => {
      await target.sender.send({ ...message, text: 'text-body-46', html: '<p>html-body-46</p>' });
      const all = (await target.delivered()).join('\n');
      expect(all).toContain('ana@example.test');
      expect(all).toContain('Subject: Tu pedido #45');
      expect(all).toContain('text-body-46');
      expect(all).toContain('<p>html-body-46</p>');
    });

    it('keeps a subject with line breaks on one header line', async () => {
      await target.sender.send({ ...message, subject: 'Hola\r\nBcc: spy@example.test' });
      const all = (await target.delivered()).join('\n');
      expect(all).toContain('Subject: Hola Bcc: spy@example.test');
      expect(all).not.toMatch(/^Bcc:/m);
    });

    it('fails with a short code and no address when the recipient is refused', async () => {
      if (!target.rejectedAddress) return;
      const failure = await target.sender.send({ ...message, to: target.rejectedAddress }).catch((e: Error) => e);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe('smtp_rcpt_550');
    });
  });
}
