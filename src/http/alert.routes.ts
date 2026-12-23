import { AppError, type createAuth } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { AlertService } from '../application/alerts.service.js';
import { alertRulesInput } from '../domain/alerts.js';
import { requireCsrf } from './csrf.js';

export interface AlertRoutesDeps {
  service: Pick<AlertService, 'settings' | 'save'>;
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff'>;
  allowedOrigins: readonly string[];
  csrfCookie: string;
}

/** Registers GET /alert-rules, which every console reads, and PUT /alert-rules for the owner. */
export function registerAlertRoutes(app: Express, deps: AlertRoutesDeps): void {
  app.get('/api/v1/alert-rules', deps.auth.requireStaff('orders.view'), async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store').json(await deps.service.settings());
  });

  app.put(
    '/api/v1/alert-rules',
    deps.auth.requireStaff('settings.manage'),
    requireCsrf({ allowedOrigins: deps.allowedOrigins, cookieName: deps.csrfCookie }),
    async (req, res) => {
      const input = alertRulesInput.safeParse(req.body);
      if (!input.success) {
        throw new AppError('validation_error', input.error.issues.map((issue) => issue.path.join('.')).join(', '));
      }
      res.setHeader('Cache-Control', 'no-store').json(await deps.service.save(input.data));
    },
  );
}
