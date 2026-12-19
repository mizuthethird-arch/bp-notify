import { createHash, timingSafeEqual } from 'node:crypto';
import { AppError, type DbPool } from '@barpraza/service-kit';
import { guestExpiresAt, isAllowedEndpoint, readyPayload, type SubscribeInput } from '../domain/push.js';
import {
  deleteSubscription,
  deleteSubscriptions,
  findOrderTracking,
  findReadySubscriptions,
  purgePush,
  saveSubscription,
} from '../infrastructure/push.repository.js';
import type { PushSender } from '../ports/push.js';

export interface PushServiceDeps {
  pool: DbPool;
  sender: PushSender;
  venueId: string;
  allowedOrigins: readonly string[];
  now?: () => Date;
  onError?: (error: unknown) => void;
}

/** The signed-in person behind a subscription request. Empty for a guest. */
export interface PushIdentity {
  customerId?: string;
  staffId?: string;
}

const sameHash = (stored: string, token: string): boolean => {
  const left = Buffer.from(stored, 'hex');
  const right = createHash('sha256').update(token).digest();
  return left.length === right.length && timingSafeEqual(left, right);
};

/** Stores push subscriptions and sends "your order is ready" to the guest and customer devices of an order. */
export function createPushService(deps: PushServiceDeps) {
  const now = deps.now ?? (() => new Date());

  async function scopeOf(
    input: SubscribeInput,
    identity: PushIdentity,
  ): Promise<{ scope: string; expiresAt: Date | null }> {
    if (input.kind === 'guest') {
      const tracking = await findOrderTracking(deps.pool, input.order_id);
      if (!tracking?.trackingTokenHash || !sameHash(tracking.trackingTokenHash, input.tracking_token)) {
        throw new AppError('not_found', 'Order not found');
      }
      return { scope: tracking.orderId, expiresAt: guestExpiresAt(tracking.pickupAt) };
    }
    const person = input.kind === 'customer' ? identity.customerId : identity.staffId;
    if (!person) throw new AppError('session_expired', 'Session expired');
    return { scope: person, expiresAt: null };
  }

  return {
    /** Saves the device of a guest (one order), a customer or a staff member and returns its id and expiry. */
    async subscribe(input: SubscribeInput, identity: PushIdentity): Promise<{ id: string; expires_at: string | null }> {
      if (!isAllowedEndpoint(input.subscription.endpoint, deps.allowedOrigins)) {
        throw new AppError('validation_error', 'Invalid push endpoint');
      }
      const { scope, expiresAt } = await scopeOf(input, identity);
      const id = await saveSubscription(deps.pool, {
        venueId: deps.venueId,
        kind: input.kind,
        scope,
        locale: input.locale,
        target: { endpoint: input.subscription.endpoint, ...input.subscription.keys },
        expiresAt,
      });
      return { id, expires_at: expiresAt?.toISOString() ?? null };
    },

    /** Removes a device. The id only reaches the device that subscribed. */
    async unsubscribe(id: string): Promise<void> {
      if (!(await deleteSubscription(deps.pool, id))) throw new AppError('not_found', 'Subscription not found');
    },

    /** Pushes "ready" to every live device of the order and drops the devices the push service forgot. */
    async notifyReady(orderId: string): Promise<{ sent: number; removed: number }> {
      const tracking = await findOrderTracking(deps.pool, orderId);
      if (!tracking) return { sent: 0, removed: 0 };
      const devices = await findReadySubscriptions(deps.pool, orderId, tracking.customerId, now());
      const gone: string[] = [];
      let sent = 0;
      for (const device of devices) {
        const payload = readyPayload({ locale: device.locale, orderNumber: tracking.orderNumber, orderId });
        try {
          if ((await deps.sender.send(device, payload)) === 'gone') gone.push(device.id);
          else sent += 1;
        } catch (error) {
          deps.onError?.(error);
        }
      }
      await deleteSubscriptions(deps.pool, gone);
      return { sent, removed: gone.length };
    },

    /** Deletes expired devices and old tracking rows. */
    async purge(retentionDays: number): Promise<void> {
      await purgePush(deps.pool, now(), retentionDays);
    },
  };
}

export type PushService = ReturnType<typeof createPushService>;
