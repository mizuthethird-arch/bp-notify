import { PRAZA_LOGO_PNG_BASE64 } from '../assets/praza-logo.js';
import type { InlineImage } from '../ports/mail.js';
import { escapeHtml } from './templates.js';

const LOGO_CID = 'praza-logo';
const INK = '#1e1b18';
const PAPER = '#e9e1d3';
const MUTED = '#5a5044';
const OUTER = '#ddd3c3';
const ORANGE = '#e8892b';
const FONT = 'Arial,Helvetica,sans-serif';

/** The mascot, sent inside the mail and shown through `cid:praza-logo`. */
export const LOGO: InlineImage = {
  cid: LOGO_CID,
  filename: 'praza-logo.png',
  contentType: 'image/png',
  base64: PRAZA_LOGO_PNG_BASE64,
};

/** The Bar Praza mail: dark header with the logo, heading, body and footer. Inline styles only, because some mail apps drop style blocks. */
export function mailFrame(parts: { heading: string; bodyHtml: string; footer: string }): string {
  return [
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${OUTER};padding:32px 0">`,
    '<tr><td align="center">',
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:100%;border:2px solid ${INK};font-family:${FONT}">`,
    `<tr><td style="background:${INK};padding:16px 28px">`,
    '<table role="presentation" cellpadding="0" cellspacing="0"><tr>',
    `<td style="padding-right:14px"><img src="cid:${LOGO_CID}" width="64" height="64" alt="Bar Praza" style="display:block;width:64px;height:64px;border:0"></td>`,
    `<td><span style="font-family:'Arial Black',Arial,sans-serif;font-size:30px;font-weight:900;letter-spacing:1px;color:${ORANGE}">BAR PRAZA</span></td>`,
    '</tr></table>',
    '</td></tr>',
    `<tr><td style="background:${PAPER};padding:32px 28px">`,
    `<h1 style="margin:0 0 12px;font-family:${FONT};font-size:30px;line-height:1.2;color:${INK}">${parts.heading}</h1>`,
    parts.bodyHtml,
    '</td></tr>',
    `<tr><td style="background:${PAPER};padding:16px 28px;border-top:2px solid ${INK};font-size:13px;color:${MUTED}">${parts.footer}</td></tr>`,
    '</table>',
    '</td></tr>',
    '</table>',
  ].join('\n');
}

export const paragraph = (html: string): string =>
  `<p style="margin:0 0 24px;font-size:16px;line-height:1.5;color:${MUTED}">${html}</p>`;

export const button = (href: string, label: string): string =>
  `<p style="margin:0 0 28px"><a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 22px;background:${INK};color:${PAPER};font-size:15px;font-weight:700;text-decoration:none">${label}</a></p>`;

/** The six digits of a sign-in code, one per box. */
export function digitBoxes(code: string): string {
  const cells = [...code].map(
    (digit) =>
      `<td class="code-digit" style="width:52px;height:64px;border:2px solid ${INK};background:${PAPER};font-family:'Courier New',Courier,monospace;font-size:32px;font-weight:700;color:${INK};text-align:center">${digit}</td>`,
  );
  return `<table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:0 auto 28px"><tr>${cells.join('<td style="width:8px"></td>')}</tr></table>`;
}

/** The code of a gift card in one box. */
export const codeBox = (code: string): string =>
  `<p style="margin:0 0 24px;padding:16px;border:2px solid ${INK};font-family:'Courier New',Courier,monospace;font-size:24px;font-weight:700;color:${INK};text-align:center">${escapeHtml(code)}</p>`;
