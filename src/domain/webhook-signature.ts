import { createHmac, timingSafeEqual } from 'node:crypto';

function sameText(left: string, right: string): boolean {
  const [a, b] = [Buffer.from(left), Buffer.from(right)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True when X-Hub-Signature-256 signs the exact body with the secret of the WhatsApp app. */
export function isSignedByWhatsapp(secret: string, body: string, header: string): boolean {
  return sameText(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`, header);
}

/** The X-Twilio-Signature of a form: the address with its query, then every field and value in order of name. */
export function twilioSignature(token: string, url: string, fields: Record<string, unknown>): string {
  const text = Object.keys(fields)
    .sort()
    .map((name) => name + String(fields[name]))
    .join('');
  return createHmac('sha1', token)
    .update(url + text)
    .digest('base64');
}

export const isSignedByTwilio = (token: string, url: string, fields: Record<string, unknown>, header: string) =>
  sameText(twilioSignature(token, url, fields), header);

export const isSameSecret = sameText;
