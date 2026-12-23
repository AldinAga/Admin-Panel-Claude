import { describeReason, LICENCE_STATE_FILTERS, reasonsOfFilter } from './licence-state';

describe('licence state mapping', () => {
  it.each([
    ['valid', 'valid'],
    ['grace', 'grace'],
    ['expired', 'expired'],
    ['hard_lock', 'locked'],
    ['suspended', 'locked'],
    ['cancelled', 'locked'],
    ['revoked', 'locked'],
  ])('reason %s is state %s, with one sentence', (reason, state) => {
    const d = describeReason(reason);
    expect(d.state).toBe(state);
    expect(d.cause).toMatch(/^[^.]+\.$/);
  });

  it('no licence (null) and an unknown reason have no state', () => {
    expect(describeReason(null)).toEqual({ state: null, cause: null });
    expect(describeReason('whatever')).toEqual({ state: null, cause: null });
  });

  it('each filter covers exactly its reasons, and every reason is reachable from one filter', () => {
    expect(reasonsOfFilter('valid')).toEqual(['valid']);
    expect(reasonsOfFilter('grace')).toEqual(['grace']);
    expect(reasonsOfFilter('expired')).toEqual(['expired']);
    expect([...(reasonsOfFilter('locked') as string[])].sort()).toEqual(['cancelled', 'hard_lock', 'revoked', 'suspended']);
    expect(reasonsOfFilter('none')).toBe('none');
    expect(LICENCE_STATE_FILTERS).toEqual(['valid', 'grace', 'expired', 'locked', 'none']);
  });
});
