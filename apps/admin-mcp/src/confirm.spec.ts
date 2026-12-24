import { CONFIRM_TTL_MS, ConfirmStore, canonicalJson, keyHashOf } from './confirm';

const KEY_A = keyHashOf('mk_KeyAAAAAAAAAAAAAAAAAAAA');
const KEY_B = keyHashOf('mk_KeyBBBBBBBBBBBBBBBBBBBB');

describe('ConfirmStore', () => {
  let t = 1_000_000;
  const store = () => new ConfirmStore(() => t);
  beforeEach(() => {
    t = 1_000_000;
  });

  it('accepts the exact parameters once, whatever the key order', () => {
    const s = store();
    const { token } = s.issue('update_plan', { id: 'p1', priceMinor: 100 }, KEY_A);
    expect(s.consume(token, 'update_plan', { priceMinor: 100, id: 'p1' }, KEY_A)).toEqual({ ok: true });
  });

  it('refuses other parameter values', () => {
    const s = store();
    const { token } = s.issue('update_plan', { id: 'p1', priceMinor: 100 }, KEY_A);
    expect(s.consume(token, 'update_plan', { id: 'p1', priceMinor: 101 }, KEY_A)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('refuses another tool with the same parameters', () => {
    const s = store();
    const { token } = s.issue('update_plan', { id: 'p1' }, KEY_A);
    expect(s.consume(token, 'create_plan', { id: 'p1' }, KEY_A)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('is single use', () => {
    const s = store();
    const { token } = s.issue('update_plan', { id: 'p1' }, KEY_A);
    expect(s.consume(token, 'update_plan', { id: 'p1' }, KEY_A).ok).toBe(true);
    expect(s.consume(token, 'update_plan', { id: 'p1' }, KEY_A)).toEqual({ ok: false, reason: 'unknown_or_used' });
  });

  it('a wrong attempt burns the token, so the right call afterwards fails too', () => {
    const s = store();
    const { token } = s.issue('update_plan', { id: 'p1' }, KEY_A);
    expect(s.consume(token, 'update_plan', { id: 'other' }, KEY_A).ok).toBe(false);
    expect(s.consume(token, 'update_plan', { id: 'p1' }, KEY_A).ok).toBe(false);
  });

  it('expires after 5 minutes by the injected clock', () => {
    const s = store();
    const { token } = s.issue('update_plan', { id: 'p1' }, KEY_A);
    t += CONFIRM_TTL_MS - 1;
    const second = s.issue('update_plan', { id: 'p2' }, KEY_A);
    expect(s.consume(second.token, 'update_plan', { id: 'p2' }, KEY_A).ok).toBe(true);
    t += 1;
    expect(s.consume(token, 'update_plan', { id: 'p1' }, KEY_A)).toEqual({ ok: false, reason: 'expired' });
    expect(CONFIRM_TTL_MS).toBe(300_000);
  });

  it('is bound to the key of the caller', () => {
    const s = store();
    const { token } = s.issue('update_plan', { id: 'p1' }, KEY_A);
    expect(s.consume(token, 'update_plan', { id: 'p1' }, KEY_B)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('a token from another process (other secret) is refused', () => {
    const { token } = store().issue('update_plan', { id: 'p1' }, KEY_A);
    expect(store().consume(token, 'update_plan', { id: 'p1' }, KEY_A).ok).toBe(false);
  });

  it('rejects garbage', () => {
    expect(store().consume('nodot', 'x', {}, KEY_A)).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('canonicalJson', () => {
  it('sorts keys, keeps array order, ignores undefined', () => {
    expect(canonicalJson({ b: 1, a: [2, 1], c: undefined })).toBe('{"a":[2,1],"b":1}');
  });
});
