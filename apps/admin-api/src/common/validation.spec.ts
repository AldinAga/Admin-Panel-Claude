import { DomainError } from './errors';
import { isUniqueViolationOn, rethrowConstraintViolation } from './validation';

describe('rethrowConstraintViolation', () => {
  const caught = (err: unknown): unknown => {
    try {
      rethrowConstraintViolation(err);
    } catch (e) {
      return e;
    }
    return undefined;
  };

  it.each([
    ['23503', 'invalid_reference'],
    ['23514', 'constraint_violation'],
  ])('SQLSTATE %s (on the error or its cause) -> 422 %s with a Serbian message', (state, code) => {
    for (const err of [{ code: state }, { cause: { code: state } }]) {
      const e = caught(err);
      expect(e).toBeInstanceOf(DomainError);
      expect(e).toMatchObject({ code, status: 422 });
      expect((e as DomainError).message).toMatch(/[a-z]/);
    }
  });

  it('anything else is rethrown unchanged (so it still becomes a logged 500, not a swallowed error)', () => {
    const original = new Error('boom');
    expect(caught(original)).toBe(original);
    const unique = { code: '23505' };
    expect(caught(unique)).toBe(unique);
  });
});

describe('isUniqueViolationOn', () => {
  it('matches only the named constraint, on the error or its cause', () => {
    expect(isUniqueViolationOn({ code: '23505', constraint: 'x' }, 'x')).toBe(true);
    expect(isUniqueViolationOn({ cause: { code: '23505', constraint: 'x' } }, 'x')).toBe(true);
    expect(isUniqueViolationOn({ code: '23505', constraint: 'other' }, 'x')).toBe(false);
    expect(isUniqueViolationOn({ code: '23505' }, 'x')).toBe(false);
    expect(isUniqueViolationOn({ code: '23503', constraint: 'x' }, 'x')).toBe(false);
  });
});
