import type { WebhookRoutesDeps } from '../../src/http/webhook.routes.js';

/** The provider webhooks for tests of other routes: every signature is checked and nothing is stored. */
export const webhookDeps: WebhookRoutesDeps = {
  service: {
    onWhatsappMessage: () => Promise.resolve(),
    onWhatsappStatus: () => Promise.resolve(),
    onSmsReceipt: () => Promise.resolve(true),
  },
  whatsappAppSecret: 'whatsapp-app-secret',
  whatsappVerifyToken: 'whatsapp-verify-token',
  smsAuthToken: 'sms-auth-token-for-tests',
  webhooksUrl: 'https://api.bar.test/api/v1/webhooks',
};
