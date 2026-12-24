import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { alertPayload, type StaffAlert } from '../src/domain/alerts.js';
import { staffIdOf } from '../src/http/staff-id.js';

const ALERTS: Array<[StaffAlert, string, string]> = [
  [{ event: 'order.created', orderId: 'o', number: 7 }, 'Pedido nuevo #7', 'Pedido novo #7'],
  [
    { event: 'order.late', orderId: 'o', number: 7, minutes: 11 },
    'El pedido #7 lleva 11 min sin aceptar',
    'O pedido #7 leva 11 min sen aceptar',
  ],
  [{ event: 'print.failed', printerId: 'p' }, 'Una impresora no responde', 'Unha impresora non responde'],
  [
    { event: 'customer.erasure_requested', requestId: 'r', dueAt: '2027-01-20T10:00:00Z' },
    'Un cliente pide borrar sus datos. Plazo: 20/1/2027',
    'Un cliente pide borrar os seus datos. Prazo: 20/1/2027',
  ],
  [
    { event: 'reservation.created', reservationId: 'r', partySize: 4, startsAt: '2027-01-20T20:00:00Z' },
    'Reserva nueva: 20/1, 21:00, 4 personas',
    'Reserva nova: 20/1, 21:00, 4 persoas',
  ],
];

describe('alertPayload', () => {
  it.each(ALERTS)('writes $event in Spanish and Galician', (alert, es, gl) => {
    expect(JSON.parse(alertPayload(alert, 'es'))).toMatchObject({ title: 'Bar Praza', body: es });
    expect(JSON.parse(alertPayload(alert, 'gl'))).toMatchObject({ body: gl });
  });

  it('gives alerts of the same order the same tag, so the phone shows one', () => {
    const tags = ALERTS.slice(0, 2).map(([alert]) => (JSON.parse(alertPayload(alert, 'es')) as { tag: string }).tag);
    expect(tags).toEqual(['order-o', 'order-o']);
  });
});

describe('staffIdOf', () => {
  const requestWith = (claims: object) => {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return { headers: { cookie: `bp_staff=h.${payload}.s` } } as unknown as Request;
  };

  it('reads the staff member of the token, or the user when it has none', () => {
    expect(staffIdOf(requestWith({ stf: 'member-1' }), 'bp_staff', 'user-1')).toBe('member-1');
    expect(staffIdOf(requestWith({}), 'bp_staff', 'user-1')).toBe('user-1');
  });
});
