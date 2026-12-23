import type { Request } from 'express';
import { z } from 'zod';
import { readCookie } from './csrf.js';

const claimsSchema = z.object({ stf: z.string().min(1).max(64) });

/** The staff member id (stf claim) of the token requireStaff already verified, or the user id when it has none. */
export function staffIdOf(req: Request, cookieName: string, userId: string): string {
  const payload = readCookie(req, cookieName).split('.')[1] ?? '';
  const claims = claimsSchema.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
  return claims.success ? claims.data.stf : userId;
}
