import { AppError, type createAuth } from '@barpraza/service-kit';
import type { StaffIdentity } from '@barpraza/service-kit';
import type { Express, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { staffIdOf } from './staff-id.js';
import type { PushIdentity, PushService } from '../application/push.service.js';
import { subscribeSchema } from '../domain/push.js';

export interface PushRoutesDeps {
  service: PushService;
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff' | 'requireCustomer'>;
  vapidPublicKey: string;
  staffCookie: string;
  /** Origins of the apps that may subscribe a signed-in person. */
  allowedOrigins: readonly string[];
}

const subscriptionId = z.uuid();

function runGuard(guard: RequestHandler, req: Request, res: Response): Promise<void> {
  return new Promise((resolve, reject) => {
    void Promise.resolve(guard(req, res, () => resolve())).catch(reject);
  });
}

/** Registers the Web Push routes: the public key, subscribe (guest, customer or staff device) and unsubscribe. */
export function registerPushRoutes(app: Express, deps: PushRoutesDeps): void {
  const requireCustomer = deps.auth.requireCustomer();
  const requireStaff = deps.auth.requireStaff('orders.view');

  async function identityOf(kind: 'customer' | 'staff', req: Request, res: Response): Promise<PushIdentity> {
    if (!deps.allowedOrigins.includes(req.get('origin') ?? '')) throw new AppError('csrf', 'Request blocked');
    if (kind === 'customer') {
      await runGuard(requireCustomer, req, res);
      return { customerId: (res.locals['customer'] as { userId: string }).userId };
    }
    await runGuard(requireStaff, req, res);
    const { userId, role } = res.locals['staff'] as StaffIdentity;
    return { staff: { userId, role, staffId: staffIdOf(req, deps.staffCookie, userId) } };
  }

  app.get('/api/v1/push/vapid-key', (_req, res) => {
    res.json({ public_key: deps.vapidPublicKey });
  });

  app.post('/api/v1/push/subscriptions', async (req, res) => {
    const parsed = subscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError('validation_error', parsed.error.issues.map((issue) => issue.path.join('.')).join(', '));
    }
    const input = parsed.data;
    const identity = input.kind === 'guest' ? {} : await identityOf(input.kind, req, res);
    const created = await deps.service.subscribe(input, identity);
    res.setHeader('Cache-Control', 'no-store').status(201).json(created);
  });

  app.delete('/api/v1/push/subscriptions/:id', async (req, res) => {
    const id = subscriptionId.safeParse(req.params['id']);
    if (!id.success) throw new AppError('not_found', 'Subscription not found');
    await deps.service.unsubscribe(id.data);
    res.status(204).end();
  });
}
