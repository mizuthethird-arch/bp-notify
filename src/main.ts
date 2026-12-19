import { createBroker, createLogger, createPool, createRelay, listenForShutdown } from '@barpraza/service-kit';
import { createMailSender } from './adapters/providers/mail-provider.js';
import { buildApp } from './app.js';
import { createNotifyService } from './application/notify.service.js';
import { createRetryWorker } from './application/retry.worker.js';
import { loadNotifyConfig } from './config.js';
import { startNotifyConsumer } from './consumers/notify.consumer.js';

const config = loadNotifyConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);
const mailSender = createMailSender(config);

const notifyService = createNotifyService({
  pool,
  mailSender,
  venueId: config.VENUE_ID,
  recipientSalt: config.RECIPIENT_HASH_SALT,
});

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
});

const server = buildApp(config.SERVICE_NAME, pool, logger, broker).listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});

listenForShutdown({
  server,
  pool,
  logger,
  consumers: [consumer, retryWorker, relay, { stop: () => broker.close() }],
});
