import { AppError, type createAuth } from '@barpraza/service-kit';
import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { DirectMessagesService } from '../application/direct-messages.service.js';
import type { ReviewMessagesService } from '../application/review-messages.service.js';
import type { createSupplierMessagesService } from '../application/supplier-messages.service.js';
import { MESSAGE_NAMES } from '../domain/messages.js';

export interface MessageRoutesDeps {
  service: ReturnType<typeof createSupplierMessagesService>;
  reviews: ReviewMessagesService;
  direct: DirectMessagesService;
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>;
}

const PHONE = /^\+?[0-9 ]{9,20}$/;
const rest = { subject: z.string().min(1).max(200), text: z.string().min(1).max(20_000) };
const messageSchema = z.discriminatedUnion('channel', [
  z.strictObject({ channel: z.literal('email'), to: z.email().max(254), ...rest }),
  z.strictObject({ channel: z.literal('whatsapp'), to: z.string().regex(PHONE), ...rest }),
]);

const reviewSchema = z.strictObject({
  order_id: z.uuid(),
  review_url: z.url({ protocol: /^https?$/ }).max(500),
});

const directFields = {
  template: z.enum(MESSAGE_NAMES),
  locale: z.enum(['es', 'gl']),
  variables: z.record(z.string(), z.string().max(1000)).refine((variables) => Object.keys(variables).length <= 12),
};
const directSchema = z.discriminatedUnion('channel', [
  z.strictObject({ channel: z.literal('email'), to: z.email().max(254), ...directFields }),
  z.strictObject({ channel: z.literal('sms'), to: z.string().regex(PHONE), ...directFields }),
  z.strictObject({ channel: z.literal('push'), to: z.string().min(5).max(64), ...directFields }),
]);

/** /internal/* is for services on the compose network only: a request that carries a browser cookie is refused. */
function refuseCookies(req: Request, _res: Response, next: NextFunction): void {
  if (req.headers.cookie) throw new AppError('forbidden', 'Forbidden');
  next();
}

/** Registers the messages other services send: to a supplier (messages.send) and to ask a customer for a review (messages.review) and with one of the texts of bp-notify (notifications.send). */
export function registerMessageRoutes(app: Express, { service, reviews, direct, auth }: MessageRoutesDeps): void {
  app.post('/internal/messages', refuseCookies, auth.requireService('messages.send'), async (req, res) => {
    const body = messageSchema.safeParse(req.body);
    if (!body.success) {
      const message = 'channel is email or whatsapp, with to, subject and text';
      return void res.status(422).json({ error: { code: 'validation_error', message } });
    }
    const sent = await service.send(body.data);
    if (sent === null) {
      const message = 'The message could not be sent';
      return void res.status(502).json({ error: { code: 'send_failed', message } });
    }
    res.json(sent);
  });

  app.post('/internal/review-messages', refuseCookies, auth.requireService('messages.review'), async (req, res) => {
    const body = reviewSchema.safeParse(req.body);
    if (!body.success) {
      const message = 'order_id and review_url, a web address';
      return void res.status(422).json({ error: { code: 'validation_error', message } });
    }
    const answer = await reviews.send(body.data.order_id, body.data.review_url);
    if (answer === 'no_consent') {
      const message = 'The customer did not accept marketing messages';
      return void res.status(409).json({ error: { code: 'no_consent', message } });
    }
    if (answer === 'send_failed') {
      const message = 'The message could not be sent';
      return void res.status(502).json({ error: { code: 'send_failed', message } });
    }
    res.json(answer);
  });

  app.post('/internal/notifications', refuseCookies, auth.requireService('notifications.send'), async (req, res) => {
    const body = directSchema.safeParse(req.body);
    const answer = body.success ? await direct.send(body.data) : 'invalid';
    if (answer === 'invalid') {
      const message = 'The template, its channel, the address or a variable is missing or wrong';
      return void res.status(422).json({ error: { code: 'validation_error', message } });
    }
    if (answer === 'no_device') {
      const message = 'The customer has no device with notifications';
      return void res.status(409).json({ error: { code: 'no_device', message } });
    }
    if (answer === 'send_failed') {
      const message = 'The message could not be sent';
      return void res.status(502).json({ error: { code: 'send_failed', message } });
    }
    res.json(answer);
  });
}
