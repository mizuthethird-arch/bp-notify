import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { readCookie, requireCsrf } from '../src/http/csrf.js';

const request = (cookie?: string) => ({ headers: { cookie } }) as unknown as Request;

describe('readCookie', () => {
  it('is empty without a Cookie header or without that cookie', () => {
    expect(readCookie(request(), 'a')).toBe('');
    expect(readCookie(request('b=1'), 'a')).toBe('');
  });

  it('keeps an equals sign inside the value', () => {
    expect(readCookie(request('b=1; a=x=y'), 'a')).toBe('x=y');
  });
});

describe('requireCsrf', () => {
  it('blocks a request without the token or the origin', () => {
    const check = requireCsrf({ cookieName: 'a', allowedOrigins: ['https://bp.localhost'] });
    const next = vi.fn();
    const bare = { headers: { cookie: 'a=token' }, get: () => undefined } as unknown as Request;
    expect(() => check(bare, {} as Response, next)).toThrow('Request blocked');
    expect(next).not.toHaveBeenCalled();
  });
});
