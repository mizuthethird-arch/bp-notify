import { describe, expect, it } from 'vitest';
import { safeErrorMeta } from '../src/domain/error-meta.js';

describe('safeErrorMeta', () => {
  it('returns UnknownError for a value that is not an error', () => {
    expect(safeErrorMeta('boom')).toEqual({ errorName: 'UnknownError' });
  });

  it('keeps the name and a string code, never the message or the SQL', () => {
    const error = Object.assign(new Error('Data too long, sql: INSERT ... x@example.com'), {
      code: 'ER_DATA_TOO_LONG',
      sql: 'INSERT INTO order_contacts VALUES (x@example.com)',
    });
    expect(safeErrorMeta(error)).toEqual({ errorName: 'Error', errorCode: 'ER_DATA_TOO_LONG' });
  });

  it('omits the code when it is not a string', () => {
    expect(safeErrorMeta(new RangeError('x'))).toEqual({ errorName: 'RangeError' });
  });
});
