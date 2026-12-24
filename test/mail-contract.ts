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

    it('delivers a subject with accents and the images the html shows', async () => {
      const image = { cid: 'logo', filename: 'logo.png', contentType: 'image/png', base64: 'QUJD'.repeat(40) };
      const subject = 'Tu código para entrar a Bar Praza, con un asunto largo de más de una línea';
      await target.sender.send({ ...message, subject, images: [image] });
      const all = (await target.delivered()).join('\n');
      const words = [...all.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map((word) => Buffer.from(String(word[1]), 'base64'));
      expect(Buffer.concat(words).toString()).toBe(subject);
      expect(all).toContain('Content-ID: <logo>');
      expect(all).toContain('QUJD'.repeat(19));
      expect(all).not.toContain('QUJD'.repeat(20));
      expect(all).toContain('<p>html-body-45</p>');
    });

    it('fails with a short code and no address when the recipient is refused', async () => {
      if (!target.rejectedAddress) return;
      const failure = await target.sender.send({ ...message, to: target.rejectedAddress }).catch((e: Error) => e);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe('smtp_rcpt_550');
    });
  });
}
