import { Logger } from '@nestjs/common';
import { DomainError } from '../common/errors';
import { assertWindow, inWindow } from './window';

const BG = 'Europe/Belgrade';
// December: Belgrade is UTC+1, so local 23:30 is 22:30Z.
const local = (hhmm: string, day = '2026-12-07') => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.parse(`${day}T00:00:00Z`) + ((h - 1) * 60 + m) * 60_000);
};

function windowError(fn: () => void): DomainError {
  try {
    fn();
  } catch (e) {
    return e as DomainError;
  }
  throw new Error('expected a window_invalid error');
}

describe('inWindow', () => {
  it('22:00-05:00 wraps midnight: 23:30 and 04:59 are in, 05:00 and 12:00 are out', () => {
    expect(inWindow(local('23:30'), '22:00', '05:00', BG)).toBe(true);
    expect(inWindow(local('04:59'), '22:00', '05:00', BG)).toBe(true);
    expect(inWindow(local('05:00'), '22:00', '05:00', BG)).toBe(false);
    expect(inWindow(local('12:00'), '22:00', '05:00', BG)).toBe(false);
    expect(inWindow(local('22:00'), '22:00', '05:00', BG)).toBe(true);
  });

  it('01:00-03:00: 02:00 is in, 03:00 and 00:59 are out', () => {
    expect(inWindow(local('02:00'), '01:00', '03:00', BG)).toBe(true);
    expect(inWindow(local('03:00'), '01:00', '03:00', BG)).toBe(false);
    expect(inWindow(local('00:59'), '01:00', '03:00', BG)).toBe(false);
  });

  it('reads the clock in the given zone, not UTC', () => {
    const at = new Date('2026-12-07T00:30:00Z'); // 01:30 Belgrade, 00:30 UTC
    expect(inWindow(at, '01:00', '03:00', BG)).toBe(true);
    expect(inWindow(at, '01:00', '03:00', 'UTC')).toBe(false);
  });

  it('null/null is always in', () => {
    for (const h of ['00:00', '05:00', '12:00', '23:59']) expect(inWindow(local(h), null, null, BG)).toBe(true);
  });

  it('a DST change date (2026-03-29 02:30 local does not exist) does not throw', () => {
    const at = new Date('2026-03-29T01:30:00Z');
    expect(() => inWindow(at, '02:00', '04:00', BG)).not.toThrow();
    expect(inWindow(at, '02:00', '04:00', BG)).toBe(true); // 03:30 CEST
    expect(inWindow(new Date('2026-03-29T00:30:00Z'), '02:00', '04:00', BG)).toBe(false); // 01:30 CET, before the gap
    expect(inWindow(new Date('2026-03-29T02:30:00Z'), '02:00', '04:00', BG)).toBe(false); // 04:30 CEST, after the window
  });

  it('the autumn change date: 02:30 local happens twice and both are in a 02:00-03:00 window', () => {
    expect(inWindow(new Date('2026-10-25T00:30:00Z'), '02:00', '03:00', BG)).toBe(true); // 02:30 CEST
    expect(inWindow(new Date('2026-10-25T01:30:00Z'), '02:00', '03:00', BG)).toBe(true); // 02:30 CET
    expect(inWindow(new Date('2026-10-25T02:30:00Z'), '02:00', '03:00', BG)).toBe(false); // 03:30 CET
  });
});

describe('inWindow with a zone that is no longer valid', () => {
  it('is outside the window instead of throwing (review M6)', () => {
    expect(inWindow(local('02:30'), '02:00', '04:00', 'Mars/Base')).toBe(false);
  });

  it('says why, once per zone, so an operator who sees "no target" can find the cause (review m9)', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      for (let n = 0; n < 3; n++) inWindow(local('02:30'), '02:00', '04:00', 'Mars/Gale');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('Mars/Gale');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('assertWindow', () => {
  it('a window shorter than 10 minutes is refused, 10 minutes (also across midnight) is allowed (review M6)', () => {
    expect(windowError(() => assertWindow('02:00', '02:03', BG)).code).toBe('window_invalid');
    expect(windowError(() => assertWindow('23:55', '00:04', BG)).code).toBe('window_invalid');
    expect(() => assertWindow('02:00', '02:10', BG)).not.toThrow();
    expect(() => assertWindow('23:55', '00:05', BG)).not.toThrow();
  });

  it('accepts a valid window and null/null', () => {
    expect(() => assertWindow('22:00', '05:00', BG)).not.toThrow();
    expect(() => assertWindow(null, null, BG)).not.toThrow();
  });

  it('start == end -> 422 window_invalid', () => {
    const e = windowError(() => assertWindow('03:00', '03:00', BG));
    expect([e.code, e.status]).toEqual(['window_invalid', 422]);
  });

  it('an unknown timezone (Mars/Base) -> 422 window_invalid', () => {
    const e = windowError(() => assertWindow('01:00', '03:00', 'Mars/Base'));
    expect([e.code, e.status]).toEqual(['window_invalid', 422]);
    expect(windowError(() => assertWindow(null, null, 'Mars/Base')).code).toBe('window_invalid');
  });

  it('one bound alone, or a bad HH:MM -> 422 window_invalid', () => {
    for (const [s, e] of [['01:00', null], [null, '03:00'], ['24:00', '03:00'], ['1:00', '03:00'], ['01:00', '03:60']] as const) {
      expect(windowError(() => assertWindow(s, e, BG)).code).toBe('window_invalid');
    }
  });
});
