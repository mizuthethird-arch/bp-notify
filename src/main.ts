import { createBroker, createLogger, createPool, createRelay, listenForShutdown } from '@barpraza/service-kit';
import { createSmtpMailSender } from './adapters/providers/smtp-mail.js';
import { buildApp } from './app.js';
import { loadNotifyConfig } from './config.js';
import { startNotifyConsumer } from './consumers/notify.consumer.js';

const config = loadNotifyConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);
const mailSender = createSmtpMailSender({
  host: config.MAIL_SMTP_HOST,
  port: config.MAIL_SMTP_PORT,
  from: config.MAIL_FROM,
});

const relay = createRelay({
  pool,
  broker,
  onError: (error) => logger.error({ err: error }, 'outbox relay failed'),
});
relay.start();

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
  consumers: [consumer, relay, { stop: () => broker.close() }],
});
