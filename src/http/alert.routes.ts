import type { createAuth } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { createAlertService } from '../application/alerts.service.js';

export interface AlertRoutesDeps {
  service: Pick<ReturnType<typeof createAlertService>, 'listRules'>;
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff'>;
}

/** Registers GET /alert-rules for the owner: the alert rules of the venue. */
export function registerAlertRoutes(app: Express, deps: AlertRoutesDeps): void {
  app.get('/api/v1/alert-rules', deps.auth.requireStaff('settings.manage'), async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store').json({ rules: await deps.service.listRules() });
  });
}
