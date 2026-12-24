import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import type { DbPool } from '@barpraza/service-kit';
import type { Locale, NotificationChannel } from '../domain/events.js';
import { renderMessage, type RenderedMessage } from '../domain/messages.js';
import { renderTemplate, type RawTemplate } from '../domain/templates.js';

interface TemplateRow extends RowDataPacket {
  subject: string;
  body: string;
}

/** Loads a notification template by key, channel, and locale, falling back to 'es'. */
export async function findTemplate(
  db: PoolConnection | DbPool,
  key: string,
  channel: NotificationChannel,
  locale: Locale,
): Promise<RawTemplate | null> {
  const [rows] = await db.query<TemplateRow[]>(
    'SELECT subject, body FROM notification_templates WHERE `key` = ? AND channel = ? AND locale = ? LIMIT 1',
    [key, channel, locale],
  );
  if (rows[0]) return { subject: rows[0].subject, body: rows[0].body };
  if (locale !== 'es') {
    const [fallback] = await db.query<TemplateRow[]>(
      "SELECT subject, body FROM notification_templates WHERE `key` = ? AND channel = ? AND locale = 'es' LIMIT 1",
      [key, channel],
    );
    if (fallback[0]) return { subject: fallback[0].subject, body: fallback[0].body };
  }
  return null;
}

/** Writes a message from its stored template or, without one, from the texts of the code. Answers null when neither fits. */
export async function renderStored(
  db: PoolConnection | DbPool,
  key: string,
  channel: NotificationChannel,
  locale: Locale,
  variables: Record<string, string>,
): Promise<RenderedMessage | null> {
  const template = await findTemplate(db, key, channel, locale);
  return template ? renderTemplate(template, variables) : renderMessage(key, channel, locale, variables);
}
