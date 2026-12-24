import type { EventEnvelope } from '@barpraza/service-kit';
import { z } from 'zod';
import type { Locale } from './events.js';

export const ALERT_EVENTS = [
  'order.created',
  'order.late',
  'stock.low',
  'print.failed',
  'customer.erasure_requested',
  'reservation.created',
] as const;
export const ALERT_CHANNELS = ['sound', 'push'] as const;

export type AlertEvent = (typeof ALERT_EVENTS)[number];
export type AlertChannel = (typeof ALERT_CHANNELS)[number];

export interface AlertRule {
  id: string;
  event: AlertEvent;
  channel: AlertChannel;
  threshold_min: number;
  roles: string[];
  enabled: boolean;
}

export type DefaultAlertRule = Omit<AlertRule, 'id'>;

/** Hours of the venue without push, such as 23:30 to 08:00. */
export interface QuietHours {
  from: string;
  to: string;
}

/** The owner hears about ratings of this many stars or fewer. */
export const LOW_RATING = 2;

const LATE_MIN = 10;
const VENUE_TIME_ZONE = 'Europe/Madrid';
const ALL_ROLES = ['owner', 'floor', 'kitchen'];
const OWNER = ['owner'];

function rulesOf(event: AlertEvent, roles: string[], sound: boolean, threshold = 0): DefaultAlertRule[] {
  return [
    { event, channel: 'sound', threshold_min: threshold, roles, enabled: sound },
    { event, channel: 'push', threshold_min: threshold, roles: OWNER, enabled: false },
  ];
}

/** The rules every venue starts with. Push stays off until the owner turns it on, except for a new reservation, which has no other alert. */
export const DEFAULT_ALERT_RULES: readonly DefaultAlertRule[] = [
  ...rulesOf('order.created', ALL_ROLES, true),
  ...rulesOf('order.late', ALL_ROLES, true, LATE_MIN),
  ...rulesOf('stock.low', OWNER, false),
  ...rulesOf('print.failed', ALL_ROLES, true),
  ...rulesOf('customer.erasure_requested', OWNER, false),
  { event: 'reservation.created', channel: 'push', threshold_min: 0, roles: OWNER, enabled: true },
];

const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

const ruleInput = z
  .strictObject({
    event: z.enum(ALERT_EVENTS),
    channel: z.enum(ALERT_CHANNELS),
    threshold_min: z.int().min(0).max(120),
    enabled: z.boolean(),
  })
  .refine((rule) => (rule.event === 'order.late' ? rule.threshold_min > 0 : rule.threshold_min === 0), {
    path: ['threshold_min'],
  });

export const alertRulesInput = z.strictObject({
  rules: z
    .array(ruleInput)
    .min(1)
    .max(20)
    .refine((rules) => new Set(rules.map((rule) => `${rule.event} ${rule.channel}`)).size === rules.length),
  quiet_hours: z.strictObject({ from: timeOfDay, to: timeOfDay }).nullable(),
});

export type AlertRulesInput = z.infer<typeof alertRulesInput>;

/** True inside the quiet hours of the venue, which may cross midnight. */
export function isQuiet(quiet: QuietHours | null, at: Date): boolean {
  if (!quiet) return false;
  const time = at.toLocaleTimeString('en-GB', { timeZone: VENUE_TIME_ZONE, hour: '2-digit', minute: '2-digit' });
  const { from, to } = quiet;
  return from <= to ? time >= from && time < to : time >= from || time < to;
}

/** What the phone of a staff member is told. It carries no data of a customer. */
export type StaffAlert =
  | { event: 'order.created'; orderId: string; number: number }
  | { event: 'order.late'; orderId: string; number: number; minutes: number }
  | { event: 'stock.low'; stockItemId: string; onHand: string; minLevel: string }
  | { event: 'print.failed'; printerId: string }
  | { event: 'customer.erasure_requested'; requestId: string; dueAt: string }
  | { event: 'reservation.created'; reservationId: string; partySize: number; startsAt: string };

/** The alert of a consumed event, or null when it raises none. Late orders come from the clock instead. */
export function alertOf(event: EventEnvelope): StaffAlert | null {
  switch (event.type) {
    case 'order.created':
      return { event: event.type, orderId: event.data.order_id, number: event.data.number };
    case 'stock.low':
      return {
        event: event.type,
        stockItemId: event.data.stock_item_id,
        onHand: event.data.on_hand,
        minLevel: event.data.min_level,
      };
    case 'print.failed':
      return { event: event.type, printerId: event.data.printer_id };
    case 'customer.erasure_requested':
      return { event: event.type, requestId: event.data.request_id, dueAt: event.data.due_at };
    case 'reservation.created':
      return {
        event: event.type,
        reservationId: event.data.reservation_id,
        partySize: event.data.party_size,
        startsAt: event.data.starts_at,
      };
    default:
      return null;
  }
}

function dayOf(iso: string): string {
  return new Date(iso).toLocaleDateString('es-ES', { timeZone: VENUE_TIME_ZONE });
}

function momentOf(iso: string): string {
  return new Date(iso).toLocaleString('es-ES', {
    timeZone: VENUE_TIME_ZONE,
    day: 'numeric',
    month: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function bodyOf(alert: StaffAlert, locale: Locale): string {
  const gl = locale === 'gl';
  switch (alert.event) {
    case 'order.created':
      return `Pedido ${gl ? 'novo' : 'nuevo'} #${String(alert.number)}`;
    case 'order.late':
      return gl
        ? `O pedido #${String(alert.number)} leva ${String(alert.minutes)} min sen aceptar`
        : `El pedido #${String(alert.number)} lleva ${String(alert.minutes)} min sin aceptar`;
    case 'stock.low':
      return gl
        ? `Pouco stock: quedan ${alert.onHand} e o mínimo é ${alert.minLevel}`
        : `Poco stock: quedan ${alert.onHand} y el mínimo es ${alert.minLevel}`;
    case 'print.failed':
      return gl ? 'Unha impresora non responde' : 'Una impresora no responde';
    case 'customer.erasure_requested':
      return gl
        ? `Un cliente pide borrar os seus datos. Prazo: ${dayOf(alert.dueAt)}`
        : `Un cliente pide borrar sus datos. Plazo: ${dayOf(alert.dueAt)}`;
    case 'reservation.created':
      return `Reserva ${gl ? 'nova' : 'nueva'}: ${momentOf(alert.startsAt)}, ${String(alert.partySize)} ${gl ? 'persoas' : 'personas'}`;
  }
}

/** The panel page that solves the alert, and the tag that makes a repeated alert replace the one on the phone. */
function targetOf(alert: StaffAlert): { url: string; tag: string } {
  switch (alert.event) {
    case 'order.created':
    case 'order.late':
      return { url: '/console', tag: `order-${alert.orderId}` };
    case 'stock.low':
      return { url: '/stock', tag: `stock-${alert.stockItemId}` };
    case 'print.failed':
      return { url: '/ajustes/impresoras', tag: `printer-${alert.printerId}` };
    case 'customer.erasure_requested':
      return { url: '/clientes', tag: `request-${alert.requestId}` };
    case 'reservation.created':
      return { url: '/reservas', tag: `reservation-${alert.reservationId}` };
  }
}

/** The JSON the phone of a staff member shows for an alert. */
export function alertPayload(alert: StaffAlert, locale: Locale): string {
  return JSON.stringify({ title: 'Bar Praza', body: bodyOf(alert, locale), ...targetOf(alert) });
}
