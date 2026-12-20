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
import { createWebPushSender } from './adapters/providers/web-push-sender.js';
import { buildApp } from './app.js';
import { createAlertService } from './application/alerts.service.js';
import { createNotifyService } from './application/notify.service.js';
import { createPushService } from './application/push.service.js';
import { createRetryWorker } from './application/retry.worker.js';
import { loadNotifyConfig } from './config.js';
import { startNotifyConsumer } from './consumers/notify.consumer.js';
import { safeErrorMeta } from './domain/error-meta.js';
import { defaultAllowedOrigins } from './domain/push.js';

const config = loadNotifyConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);
const mailSender = createMailSender(config);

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

const notifyService = createNotifyService({
  pool,
  mailSender,
  venueId: config.VENUE_ID,
  recipientSalt: config.RECIPIENT_HASH_SALT,
});

const alertService = createAlertService({ pool, venueId: config.VENUE_ID });

const relay = createRelay({
  pool,
  broker,
  onError: (error) =>
    logger.error({ err: error instanceof Error ? error.message : String(error) }, 'outbox relay failed'),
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
  onError: (error) =>
    logger.error({ err: error instanceof Error ? error.message : String(error) }, 'retry worker failed'),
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
});

const auth = createAuth({
  jwksUrl: config.JWKS_URL,
  issuer: config.JWT_ISSUER,
  staffCookie: config.STAFF_COOKIE,
  customerCookie: config.CUSTOMER_COOKIE,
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
    allowedOrigins: config.CSRF_ALLOWED_ORIGINS,
  },
  { service: alertService, auth },
).listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});

listenForShutdown({
  server,
  pool,
  logger,
  consumers: [consumer, retryWorker, relay, { stop: () => broker.close() }],
});
