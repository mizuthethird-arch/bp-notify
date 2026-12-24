import { describe, expect, it } from 'vitest';
import type { MessageName } from '../src/domain/message-texts.js';
import { MESSAGE_NAMES, renderMessage } from '../src/domain/messages.js';

const LINK = 'https://panel.test/auth/reset#token=abc';
const ALL = {
  code: '482917',
  link: LINK,
  url: 'https://bar.test/carta',
  orderNumber: '45',
  total: '12,50 €',
  number: 'F-7',
  amount: '50,00 €',
  expires_on: '24/12/28',
  name: 'Ana',
  date: '31/12/2026',
  time: '21:00',
  party_size: '4',
};
const mail = (name: MessageName, variables: Record<string, string> = ALL, locale: 'es' | 'gl' = 'es') =>
  renderMessage(name, 'email', locale, variables);

describe('mails', () => {
  it.each(MESSAGE_NAMES.flatMap((name) => [[name, 'es'] as const, [name, 'gl'] as const]))(
    'writes %s in %s with the logo and no empty variable',
    (name, locale) => {
      const written = mail(name, ALL, locale);
      expect(written?.subject).not.toBe('');
      expect(written?.html).toContain('src="cid:praza-logo"');
      expect(written?.images?.map((image) => image.cid)).toEqual(['praza-logo']);
      expect(`${String(written?.subject)}${String(written?.html)}${String(written?.text)}`).not.toMatch(
        /\{\{|undefined/,
      );
    },
  );

  it('writes each language', () => {
    expect(mail('staff_password_changed', {})?.subject).toBe('Tu contraseña de Bar Praza se ha cambiado');
    expect(mail('staff_password_changed', {}, 'gl')?.subject).toBe('O teu contrasinal de Bar Praza cambiou');
  });

  it('shows the sign-in code in boxes, without any link', () => {
    const written = mail('staff_magic_link', { code: '482917' });
    const digits = [...String(written?.html).matchAll(/class="code-digit"[^>]*>(\d)</g)].map((match) => match[1]);
    expect(digits.join('')).toBe('482917');
    expect(written?.text).toContain('Tu código: 482 917');
    expect(written?.html).not.toMatch(/<a\b/);
    expect(written?.subject).not.toContain('482');
  });

  it('puts the link once in the text and once in the button', () => {
    const written = mail('staff_password_reset', { link: LINK });
    expect(written?.text.split(LINK)).toHaveLength(2);
    expect(written?.html.split(`href="${LINK}"`)).toHaveLength(2);
  });

  it('shows the code and the message of a gift card, escaped', () => {
    const card = { code: 'ABCD-1234', amount: '50,00 €', expires_on: '24/12/28', message: 'Feliz <b>día</b>' };
    const written = mail('gift_card', card);
    expect(written?.html).toContain('ABCD-1234');
    expect(written?.html).toContain('«Feliz &lt;b&gt;día&lt;/b&gt;»');
    expect(written?.text).toContain('«Feliz <b>día</b>»');
    expect(mail('gift_card', { ...card, message: '' })?.html).not.toContain('«');
  });

  it('keeps a name with markup or line breaks harmless', () => {
    const name = '<img src=x>\r\nBcc: spy@example.test';
    expect(mail('reservation_confirmed', { ...ALL, name })?.html).not.toContain('<img src=x>');
    expect(mail('reservation_confirmed', { ...ALL, date: 'hoy\r\nBcc: spy' })?.subject).not.toMatch(/[\r\n]/);
  });

  it.each([
    ['staff_magic_link', {}],
    ['staff_magic_link', { code: '12ab56' }],
    ['staff_invitation', {}],
    ['staff_invitation', { link: 'javascript:alert(1)' }],
    ['staff_invitation', { link: 'not a link' }],
    ['waitlist_reopened', { url: 'data:text/html,x' }],
    ['reservation_confirmed', { ...ALL, party_size: '' }],
  ] as const)('refuses %s with %o', (name, variables) => {
    expect(mail(name, variables)).toBeNull();
  });
});

describe('other channels', () => {
  it('writes the reservation and the waitlist for a phone', () => {
    expect(renderMessage('reservation_confirmed', 'sms', 'es', ALL)?.text).toBe(
      'Bar Praza: Ana, tu mesa está reservada el 31/12/2026 a las 21:00. Personas: 4.',
    );
    expect(renderMessage('waitlist_reopened', 'sms', 'gl', ALL)?.text).toContain('https://bar.test/carta');
    expect(renderMessage('waitlist_reopened', 'push', 'es', ALL)?.text).toBe('Ya puedes pedir otra vez');
  });

  it('never writes a secret or an unknown message there', () => {
    expect(renderMessage('staff_magic_link', 'sms', 'es', ALL)).toBeNull();
    expect(renderMessage('customer_password_reset', 'push', 'es', ALL)).toBeNull();
    expect(renderMessage('waitlist_reopened', 'whatsapp', 'es', ALL)).toBeNull();
    expect(renderMessage('toString', 'email', 'es', ALL)).toBeNull();
  });
});
