import { loadConfig, type EnvSource } from '@barpraza/service-kit';
import { z } from 'zod';

/** Reads bp-notify settings on top of the common service-kit config. */
export function loadNotifyConfig(source: EnvSource = process.env) {
  return loadConfig(
    {
      VENUE_ID: z.string().min(1).default('11111111-1111-1111-1111-111111111111'),
      PROVIDER_MAIL: z.enum(['mock', 'real']).default('mock'),
      PROVIDER_WEBPUSH: z.enum(['mock', 'real']).default('mock'),
      VAPID_PUBLIC_KEY_FILE: z.string().min(1).default('/run/secrets/vapid_public_key'),
      VAPID_PRIVATE_KEY_FILE: z.string().min(1).default('/run/secrets/vapid_private_key'),
      VAPID_SUBJECT: z.string().min(1).default('mailto:no-reply@barpraza.gal'),
      PUSH_ALLOWED_ORIGINS: z
        .string()
        .optional()
        .transform((value) => (value ? value.split(',').map((origin) => origin.trim()) : undefined)),
      JWKS_URL: z.url(),
      JWT_ISSUER: z.string().min(1),
      STAFF_COOKIE: z.string().min(1).default('__Host-bp_s_at'),
      CUSTOMER_COOKIE: z.string().min(1).default('__Host-bp_c_at'),
      CSRF_ALLOWED_ORIGINS: z
        .string()
        .min(1)
        .transform((value) => value.split(',').map((origin) => origin.trim())),
      CSRF_COOKIE: z.string().min(1).default('__Host-bp_csrf'),
      MAIL_SMTP_HOST: z.string().min(1).default('mailpit'),
      MAIL_SMTP_PORT: z.coerce.number().int().positive().default(1025),
      MAIL_FROM: z.string().min(1).default('no-reply@barpraza.gal'),
      WHATSAPP_URL: z.url().default('http://wiremock:8080/sms-whatsapp/whatsapp/v21.0/dev-phone-id'),
      WHATSAPP_TOKEN: z.string().min(1).default('dev'),
      WHATSAPP_APP_SECRET: z.string().min(16),
      WHATSAPP_VERIFY_TOKEN: z.string().min(16),
      SMS_URL: z.url().default('http://wiremock:8080/sms-whatsapp/twilio'),
      SMS_ACCOUNT_SID: z.string().min(1).default('AC00000000000000000000000000000000'),
      SMS_AUTH_TOKEN: z.string().min(16),
      SMS_FROM: z.string().min(1).default('+34900000000'),
      PUBLIC_WEBHOOKS_URL: z.url(),
      IDENTITY_URL: z.url(),
      OPS_URL: z.url(),
      SERVICE_CLIENT_SECRET: z.string().min(1),
      RECIPIENT_HASH_SALT: z.string().default('bp-notify'),
      RETRY_POLL_MS: z.coerce.number().int().positive().default(30_000),
      CONTACT_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
      RETENTION: z.enum(['on', 'off']).default('off'),
    },
    source,
  );
}
