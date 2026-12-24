import {
  createAuth,
  createBroker,
  createLogger,
  createPool,
  createRelay,
  listenForShutdown,
} from '@barpraza/service-kit';
import { readFileSync } from 'node:fs';
import { createMailSender } from './adapters/providers/mail-provider.js';
import { createWhatsappSender } from './adapters/providers/whatsapp-cloud.js';
import { createWebPushSender } from './adapters/providers/web-push-sender.js';
import { createTwilioSender } from './adapters/providers/twilio-sms.js';
import { buildApp } from './app.js';
import { createAlertService } from './application/alerts.service.js';
import { createDirectMessagesService } from './application/direct-messages.service.js';
import { createNotifyService } from './application/notify.service.js';
import { createOrderMessagesService } from './application/order-messages.service.js';
import { createProviderWebhooksService } from './application/provider-webhooks.service.js';
import { createPushService } from './application/push.service.js';
import { createReviewMessagesService } from './application/review-messages.service.js';
import { createSupplierMessagesService } from './application/supplier-messages.service.js';
import { forgetOldNotifications } from './application/retention.js';
import { createRetryWorker } from './application/retry.worker.js';
import { startDailyJob } from './infrastructure/daily-job.js';
import { loadNotifyConfig } from './config.js';
import { startNotifyConsumer } from './consumers/notify.consumer.js';
import { safeErrorMeta } from './domain/error-meta.js';
import { defaultAllowedOrigins } from './domain/push.js';
import { createFlags } from './infrastructure/flags.js';

const config = loadNotifyConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);
const mailSender = createMailSender(config);
const whatsappSender = createWhatsappSender({ url: config.WHATSAPP_URL, token: config.WHATSAPP_TOKEN });

const auth = createAuth({
  jwksUrl: config.JWKS_URL,
  issuer: config.JWT_ISSUER,
  staffCookie: config.STAFF_COOKIE,
  customerCookie: config.CUSTOMER_COOKIE,
  identityUrl: config.IDENTITY_URL,
  clientId: 'notify',
  clientSecret: config.SERVICE_CLIENT_SECRET,
});
const isEnabled = createFlags({ opsUrl: config.OPS_URL, getServiceToken: auth.getServiceToken });

const vapidPublicKey = readFileSync(config.VAPID_PUBLIC_KEY_FILE, 'utf8').trim();
const pushService = createPushService({
  pool,
  sender: createWebPushSender({
    subject: config.VAPID_SUBJECT,
    publicKey: vapidPublicKey,
    privateKey: readFileSync(config.VAPID_PRIVATE_KEY_FILE, 'utf8').trim(),
  }),
  venueId: config.VENUE_ID,
  allowedOrigins: config.PUSH_ALLOWED_ORIGINS ?? defaultAllowedOrigins(config.PROVIDER_WEBPUSH),
  onError: (error) => logger.error(safeErrorMeta(error), 'push send failed'),
});

const smsSender = createTwilioSender({
  url: config.SMS_URL,
  accountSid: config.SMS_ACCOUNT_SID,
  authToken: config.SMS_AUTH_TOKEN,
  from: config.SMS_FROM,
  webhooksUrl: config.PUBLIC_WEBHOOKS_URL,
});

const notifyService = createNotifyService({
  pool,
  mailSender,
  whatsappSender,
  smsSender,
  isEnabled,
  venueId: config.VENUE_ID,
  recipientSalt: config.RECIPIENT_HASH_SALT,
});

const alertService = createAlertService({ pool, venueId: config.VENUE_ID, push: pushService });

const supplierMessages = createSupplierMessagesService({
  pool,
  mailSender,
  whatsappSender,
  venueId: config.VENUE_ID,
  recipientSalt: config.RECIPIENT_HASH_SALT,
});

const relay = createRelay({
  pool,
  broker,
  onError: (error) => logger.error(safeErrorMeta(error), 'outbox relay failed'),
});
relay.start();

const retryWorker = createRetryWorker({
  pool,
  notifyService,
  pollMs: config.RETRY_POLL_MS,
  contactRetentionDays: config.CONTACT_RETENTION_DAYS,
  pushService,
  alertService,
  venueId: config.VENUE_ID,
  onError: (error) => logger.error(safeErrorMeta(error), 'retry worker failed'),
});
retryWorker.start();

const consumer = await startNotifyConsumer({
  broker,
  pool,
  logger,
  mailSender,
  venueId: config.VENUE_ID,
  recipientSalt: config.RECIPIENT_HASH_SALT,
  pushService,
  alertService,
  orderMessages: createOrderMessagesService({ pool, recipientSalt: config.RECIPIENT_HASH_SALT, isEnabled }),
});

const server = buildApp(
  config.SERVICE_NAME,
  pool,
  logger,
  broker,
  {
    service: pushService,
    auth,
    vapidPublicKey,
    staffCookie: config.STAFF_COOKIE,
    allowedOrigins: config.CSRF_ALLOWED_ORIGINS,
  },
  {
    service: alertService,
    auth,
    allowedOrigins: config.CSRF_ALLOWED_ORIGINS,
    csrfCookie: config.CSRF_COOKIE,
  },
  {
    service: supplierMessages,
    reviews: createReviewMessagesService({ pool, mailSender, recipientSalt: config.RECIPIENT_HASH_SALT }),
    direct: createDirectMessagesService({
      pool,
      mailSender,
      smsSender,
      push: pushService,
      venueId: config.VENUE_ID,
      recipientSalt: config.RECIPIENT_HASH_SALT,
    }),
    auth,
  },
  {
    service: createProviderWebhooksService({
      pool,
      venueId: config.VENUE_ID,
      recipientSalt: config.RECIPIENT_HASH_SALT,
      isEnabled,
    }),
    whatsappAppSecret: config.WHATSAPP_APP_SECRET,
    whatsappVerifyToken: config.WHATSAPP_VERIFY_TOKEN,
    smsAuthToken: config.SMS_AUTH_TOKEN,
    webhooksUrl: config.PUBLIC_WEBHOOKS_URL,
  },
).listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});

const retention = startDailyJob({
  name: 'retention',
  isOn: config.RETENTION === 'on',
  logger,
  run: () => forgetOldNotifications(pool, config.CONTACT_RETENTION_DAYS),
});
listenForShutdown({
  server,
  pool,
  logger,
  consumers: [retention, consumer, retryWorker, relay, { stop: () => broker.close() }],
});
