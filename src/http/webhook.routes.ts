import { rawBodyOf } from '@barpraza/service-kit';
import express, { type Express, type Response } from 'express';
import { z } from 'zod';
import { receiptUrl } from '../adapters/providers/twilio-sms.js';
import type { ProviderWebhooksService } from '../application/provider-webhooks.service.js';
import { isSameSecret, isSignedByTwilio, isSignedByWhatsapp } from '../domain/webhook-signature.js';

export interface WebhookRoutesDeps {
  service: ProviderWebhooksService;
  whatsappAppSecret: string;
  whatsappVerifyToken: string;
  smsAuthToken: string;
  webhooksUrl: string;
}

const seconds = z.string().regex(/^\d{1,12}$/);
const whatsappSchema = z.object({
  entry: z.array(
    z.object({
      changes: z.array(
        z.object({
          value: z.object({
            messages: z
              .array(
                z.object({
                  id: z.string().min(1).max(200),
                  from: z.string().regex(/^\d{8,15}$/),
                  timestamp: seconds,
                  type: z.string(),
                  text: z.object({ body: z.string() }).optional(),
                }),
              )
              .default([]),
            statuses: z
              .array(z.object({ id: z.string().min(1).max(200), status: z.string(), timestamp: seconds }))
              .default([]),
          }),
        }),
      ),
    }),
  ),
});
const receiptSchema = z.object({
  MessageSid: z.string().min(1),
  MessageStatus: z.enum(['accepted', 'queued', 'sending', 'sent', 'delivered', 'undelivered', 'failed']),
});

const refuse = (res: Response): void => {
  res.status(401).json({ error: { code: 'invalid_signature', message: 'The signature is not valid' } });
};
const invalid = (res: Response): void => {
  res.status(400).json({ error: { code: 'validation_error', message: 'The body does not match the contract' } });
};

/** Registers the webhooks WhatsApp and the SMS provider call. Nothing is read before the signature is checked. */
export function registerWebhookRoutes(app: Express, deps: WebhookRoutesDeps): void {
  app.get('/api/v1/webhooks/whatsapp', (req, res) => {
    const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
    if (mode !== 'subscribe' || !isSameSecret(deps.whatsappVerifyToken, String(token))) return refuse(res);
    res.type('text/plain').send(String(challenge));
  });

  app.post('/api/v1/webhooks/whatsapp', async (req, res) => {
    const signature = req.get('x-hub-signature-256') ?? '';
    if (!isSignedByWhatsapp(deps.whatsappAppSecret, rawBodyOf(req), signature)) return refuse(res);
    const body = whatsappSchema.safeParse(req.body);
    if (!body.success) return invalid(res);
    for (const { value } of body.data.entry.flatMap((entry) => entry.changes)) {
      for (const message of value.messages) await deps.service.onWhatsappMessage(message);
      for (const status of value.statuses) await deps.service.onWhatsappStatus(status);
    }
    res.json({ received: true });
  });

  app.post(
    '/api/v1/webhooks/sms/:provider',
    express.urlencoded({ extended: false, limit: '20kb' }),
    async (req, res) => {
      const id = String(req.query['n']);
      const fields = (req.body ?? {}) as Record<string, unknown>;
      const signature = req.get('x-twilio-signature') ?? '';
      const isSigned = isSignedByTwilio(deps.smsAuthToken, receiptUrl(deps.webhooksUrl, id), fields, signature);
      if (req.params['provider'] !== 'twilio' || !isSigned) return refuse(res);
      const receipt = receiptSchema.safeParse(fields);
      if (!receipt.success) return invalid(res);
      if (!(await deps.service.onSmsReceipt(id, receipt.data.MessageStatus))) return refuse(res);
      res.json({ received: true });
    },
  );
}
