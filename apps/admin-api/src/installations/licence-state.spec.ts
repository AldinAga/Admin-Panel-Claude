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
    ['licence_suspended', 'locked'],
    ['licence_cancelled', 'locked'],
  ])('reason %s is state %s, with one sentence', (reason, state) => {
    const d = describeReason(reason);
    expect(d.state).toBe(state);
    expect(d.cause).toMatch(/^[^.]+\.$/);
  });

  // A live suspension and a stored-licence suspension need different advice: the first says the subscription is the
  // problem, the second that it is already fixed and only the new revision is missing.
  it.each([
    ['suspended', 'licence_suspended', 'suspendovana'],
    ['cancelled', 'licence_cancelled', 'otkazana'],
  ])('%s (live row) and %s (stored licence) have different causes', (live, stored, word) => {
    const a = describeReason(live).cause!;
    const b = describeReason(stored).cause!;
    expect(a).not.toBe(b);
    expect(a).toMatch(new RegExp(`^Pretplata je ${word}`));
    expect(b).toMatch(new RegExp(`^Izdata licenca je označena kao ${word}, a pretplata`));
    expect(b).toContain('nova revizija');
  });

  it('no licence (null) and an unknown reason have no state', () => {
    expect(describeReason(null)).toEqual({ state: null, cause: null });
    expect(describeReason('whatever')).toEqual({ state: null, cause: null });
  });

  it('each filter covers exactly its reasons, and every reason is reachable from one filter', () => {
    expect(reasonsOfFilter('valid')).toEqual(['valid']);
    expect(reasonsOfFilter('grace')).toEqual(['grace']);
    expect(reasonsOfFilter('expired')).toEqual(['expired']);
    expect([...(reasonsOfFilter('locked') as string[])].sort()).toEqual(['cancelled', 'hard_lock', 'licence_cancelled', 'licence_suspended', 'revoked', 'suspended']);
    expect(reasonsOfFilter('none')).toBe('none');
    expect(LICENCE_STATE_FILTERS).toEqual(['valid', 'grace', 'expired', 'locked', 'none']);
  });
});
