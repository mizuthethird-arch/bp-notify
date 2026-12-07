import { loadConfig, type EnvSource } from '@barpraza/service-kit';
import { z } from 'zod';

/** Reads bp-notify settings on top of the common service-kit config. */
export function loadNotifyConfig(source: EnvSource = process.env) {
  return loadConfig(
    {
      VENUE_ID: z.string().min(1).default('11111111-1111-1111-1111-111111111111'),
      PROVIDER_MAIL: z.enum(['mock', 'real']).default('mock'),
      MAIL_SMTP_HOST: z.string().min(1).default('mailpit'),
      MAIL_SMTP_PORT: z.coerce.number().int().positive().default(1025),
      MAIL_FROM: z.string().min(1).default('no-reply@barpraza.gal'),
      RECIPIENT_HASH_SALT: z.string().default('bp-notify'),
      RETRY_POLL_MS: z.coerce.number().int().positive().default(30_000),
      CONTACT_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
    },
    source,
  );
}
