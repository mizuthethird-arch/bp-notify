import { createService, pingBroker, pingDb, type Broker, type DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { Logger } from 'pino';
import { registerAlertRoutes, type AlertRoutesDeps } from './http/alert.routes.js';
import { registerMessageRoutes, type MessageRoutesDeps } from './http/messages.routes.js';
import { registerPushRoutes, type PushRoutesDeps } from './http/push.routes.js';
import { registerRoutes } from './http/routes.js';

/** Builds the Express app of the service: health routes from service-kit (/readyz checks MySQL and RabbitMQ) plus the service routes and, when given, the Web Push, alert rule and supplier message routes. */
export function buildApp(
  serviceName: string,
  pool: DbPool,
  logger: Logger,
  broker: Broker,
  push?: PushRoutesDeps,
  alerts?: AlertRoutesDeps,
  messages?: MessageRoutesDeps,
): Express {
  const routes = registerRoutes(pool);
  return createService({
    serviceName,
    logger,
    ping: () => pingDb(pool),
    pingBroker: () => pingBroker(broker),
    routes: (app) => {
      routes(app);
      if (push) registerPushRoutes(app, push);
      if (alerts) registerAlertRoutes(app, alerts);
      if (messages) registerMessageRoutes(app, messages);
    },
  });
}
