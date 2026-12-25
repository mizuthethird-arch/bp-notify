import { createHash, timingSafeEqual } from 'node:crypto';
import { AppError, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import { alertPayload, type StaffAlert } from '../domain/alerts.js';
import {
  customerPayload,
  guestExpiresAt,
  isAllowedEndpoint,
  readyPayload,
  type CustomerPush,
  type SubscribeInput,
} from '../domain/push.js';
import {
  deleteSubscription,
  deleteSubscriptions,
  findOrderTracking,
  deleteStaffSubscriptions,
  findCustomerSubscriptions,
  findReadySubscriptions,
  findStaffSubscriptions,
  purgePush,
  saveSubscription,
  type ReadySubscription,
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
  staff?: { userId: string; staffId: string; role: string };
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
    const person = input.kind === 'customer' ? identity.customerId : identity.staff?.userId;
    if (!person) throw new AppError('session_expired', 'Session expired');
    return { scope: person, expiresAt: null };
  }

  /** Sends to each device and drops the ones the push service forgot. */
  async function sendTo(
    devices: ReadySubscription[],
    payloadOf: (device: ReadySubscription) => string,
  ): Promise<{ sent: number; removed: number }> {
    const gone: string[] = [];
    let sent = 0;
    for (const device of devices) {
      try {
        if ((await deps.sender.send(device, payloadOf(device))) === 'gone') gone.push(device.id);
        else sent += 1;
      } catch (error) {
        deps.onError?.(error);
      }
    }
    await deleteSubscriptions(deps.pool, gone);
    return { sent, removed: gone.length };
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
        staff: input.kind === 'staff' ? (identity.staff ?? null) : null,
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
      return sendTo(devices, ({ locale }) => readyPayload({ locale, orderNumber: tracking.orderNumber, orderId }));
    },

    /** Pushes a message to every device of a customer. */
    async notifyCustomer(customerId: string, message: CustomerPush): Promise<{ sent: number; removed: number }> {
      const payload = customerPayload(message);
      return sendTo(await findCustomerSubscriptions(deps.pool, customerId), () => payload);
    },

    /** Pushes an alert to every device of the staff with one of these roles. */
    async notifyStaff(roles: readonly string[], alert: StaffAlert): Promise<{ sent: number; removed: number }> {
      const devices = await findStaffSubscriptions(deps.pool, deps.venueId, roles);
      return sendTo(devices, ({ locale }) => alertPayload(alert, locale));
    },

    /** Forgets the devices of a person who left or changed role. They subscribe again from the panel. */
    async forgetStaff(staffId: string, tx: PoolConnection): Promise<void> {
      await deleteStaffSubscriptions(tx, staffId);
    },

    /** Deletes expired devices and old tracking rows. */
    async purge(retentionDays: number): Promise<void> {
      await purgePush(deps.pool, now(), retentionDays);
    },
  };
}

export type PushService = ReturnType<typeof createPushService>;
