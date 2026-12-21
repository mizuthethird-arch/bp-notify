export type AlertEvent = 'order.created' | 'order.late' | 'stock.low';
export type AlertChannel = 'sound' | 'push';

export interface AlertRule {
  id: string;
  event: AlertEvent;
  channel: AlertChannel;
  threshold_min: number;
  roles: string[];
  enabled: boolean;
}

export type DefaultAlertRule = Omit<AlertRule, 'id'>;

/** The owner hears about ratings of this many stars or fewer. */
export const LOW_RATING = 2;

const ALL_ROLES = ['owner', 'floor', 'kitchen'];

/** The rules every venue starts with. Low stock stays off until the owner turns it on. */
export const DEFAULT_ALERT_RULES: readonly DefaultAlertRule[] = [
  { event: 'order.created', channel: 'sound', threshold_min: 0, roles: ALL_ROLES, enabled: true },
  { event: 'order.late', channel: 'sound', threshold_min: 10, roles: ALL_ROLES, enabled: true },
  { event: 'stock.low', channel: 'push', threshold_min: 0, roles: ['owner'], enabled: false },
];
