import type { InlineImage } from '../ports/mail.js';
import type { Locale, NotificationChannel } from './events.js';
import { button, codeBox, digitBoxes, LOGO, mailFrame, paragraph } from './mail-frame.js';
import { MESSAGE_TEXTS, type MessageName, type MessageText } from './message-texts.js';
import { escapeHtml, interpolate, type RenderedTemplate } from './templates.js';

const RESERVATION = ['name', 'date', 'time', 'party_size'];
const DIGITS = /^\d{6}$/;

/** The variables each message needs. */
const REQUIRED: Record<MessageName, string[]> = {
  staff_magic_link: ['code'],
  staff_invitation: ['link'],
  staff_password_reset: ['link'],
  staff_password_changed: [],
  customer_password_reset: ['link'],
  customer_email_change: ['link'],
  customer_account_exists: ['link'],
  data_export: ['link'],
  order_receipt: ['orderNumber', 'total'],
  invoice_copy: ['number', 'link'],
  gift_card: ['code', 'amount', 'expires_on'],
  reservation_confirmed: RESERVATION,
  reservation_cancelled: RESERVATION,
  waitlist_reopened: ['url'],
};

export const MESSAGE_NAMES = Object.keys(MESSAGE_TEXTS) as [MessageName, ...MessageName[]];

export interface RenderedMessage extends RenderedTemplate {
  images?: InlineImage[];
}

const isMessage = (name: string): name is MessageName => Object.hasOwn(MESSAGE_TEXTS, name);

function isWebAddress(value: string): boolean {
  return ['http:', 'https:'].includes(URL.parse(value)?.protocol ?? '');
}

function canRender(name: MessageName, variables: Record<string, string>): boolean {
  if (REQUIRED[name].some((key) => !variables[key])) return false;
  if (name === 'staff_magic_link') return DIGITS.test(String(variables['code']));
  const link = variables['link'] ?? variables['url'];
  return link === undefined || isWebAddress(link);
}

function renderMail(text: MessageText, variables: Record<string, string>): RenderedMessage {
  const plain = (words: string) => interpolate(words, variables, false);
  const html = (words: string) => paragraph(interpolate(words, variables, true));
  const { code, link = variables['url'], message } = variables;
  const heading = interpolate(text.heading, variables, true);

  const bodyHtml = [
    html(text.intro),
    message && paragraph(`«${escapeHtml(message)}»`),
    code && (text.codeLabel ? digitBoxes(code) : codeBox(code)),
    text.button && link && button(link, text.button),
    text.note && html(text.note),
  ];
  const lines = [
    code && text.codeLabel && `${text.codeLabel} ${code.slice(0, 3)} ${code.slice(3)}`,
    plain(text.intro),
    message && `«${message}»`,
    !text.codeLabel && code,
    text.button && link,
    text.note && plain(text.note),
    text.footer,
  ];
  return {
    subject: plain(text.subject)
      .replace(/[\r\n]+/g, ' ')
      .trim(),
    html: mailFrame({ heading, bodyHtml: bodyHtml.filter(Boolean).join('\n'), footer: text.footer }),
    text: lines.filter(Boolean).join('\n\n'),
    images: [LOGO],
  };
}

/** Writes one message for its channel, or answers null when it does not exist there or a variable is missing or wrong. */
export function renderMessage(
  name: string,
  channel: NotificationChannel,
  locale: Locale,
  variables: Record<string, string>,
): RenderedMessage | null {
  if (!isMessage(name) || !canRender(name, variables)) return null;
  const text: MessageText = MESSAGE_TEXTS[name][locale];
  if (channel === 'email') return renderMail(text, variables);
  const words = channel === 'sms' ? text.sms : channel === 'push' ? text.push : undefined;
  return words === undefined ? null : { subject: '', html: '', text: interpolate(words, variables, false) };
}
