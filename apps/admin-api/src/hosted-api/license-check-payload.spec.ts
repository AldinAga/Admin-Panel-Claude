import { generateSigningKeyPair, signLicenseCheck, type LicenseCheckPayload } from '@platform/licensing';
import { CHECK_INVALID, HostedApiService, licenseCheckPayload, signCheck, type LicenseCheck } from './hosted-api.service';

const signer = { keyId: 'k1', privateKeyPem: generateSigningKeyPair().privateKeyPem };
const ctx = {
  product: 'pos',
  clientId: '11111111-1111-4111-8111-111111111111',
  installationId: null,
  nonce: null,
  issuedAt: new Date('2026-12-01T10:00:00.000Z'),
};
const PERIOD_END = '2026-12-31T00:00:00.000Z';
const GRACE_END = '2027-01-07T00:00:00.000Z';

// Every shape evaluate() returns.
const answers: Record<string, LicenseCheck> = {
  'active (trial)': { status: 'active', subscriptionStatus: 'trial', modules: ['pos'], limits: { seats: 3, sms: null }, currentPeriodEnd: PERIOD_END, graceUntil: GRACE_END },
  'active (active)': { status: 'active', subscriptionStatus: 'active', modules: ['kds', 'pos'], limits: {}, currentPeriodEnd: PERIOD_END, graceUntil: GRACE_END },
  'active (past_due)': { status: 'active', subscriptionStatus: 'past_due', modules: ['pos'], limits: { seats: 0 }, currentPeriodEnd: PERIOD_END, graceUntil: GRACE_END },
  expired: { status: 'expired', modules: [], limits: {}, currentPeriodEnd: PERIOD_END, graceUntil: GRACE_END },
  suspended: { status: 'suspended', modules: [], limits: {} },
  none: { status: 'none', modules: [], limits: {} },
  error: { status: 'error', code: 'entitlement_invalid' },
};

describe('licence-check payload against the kit\'s signLicenseCheck', () => {
  it.each(Object.keys(answers))('signs the answer evaluate() gives for %s', (name) => {
    const payload = licenseCheckPayload(answers[name], ctx);
    expect(signLicenseCheck(payload, signer)).toMatchObject({ format: 1, key_id: 'k1', payload });
  });

  // The contradictions the kit refuses, built from an answer evaluate() could drift into:
  // a status outside trial/active/past_due, a limit the catalogue let through that is not
  // a whole non-negative number, a result that carries rights it must not, dates on the
  // wrong results, an error without its code, a lifetime past 10 minutes.
  const contradictions: Array<[string, string, (p: LicenseCheckPayload) => LicenseCheckPayload]> = [
    ['active (active)', 'a subscription status the kit does not know', (p) => ({ ...p, subscription_status: 'suspended' as never })],
    ['active (active)', 'active without a subscription status', (p) => ({ ...p, subscription_status: null })],
    ['active (active)', 'active without period dates', (p) => ({ ...p, current_period_end: null })],
    ['active (active)', 'active without grace date', (p) => ({ ...p, grace_until: null })],
    ['active (active)', 'a negative limit', (p) => ({ ...p, limits: { seats: -1 } })],
    ['active (active)', 'a fractional limit', (p) => ({ ...p, limits: { seats: 1.5 } })],
    ['active (active)', 'an error code on an active answer', (p) => ({ ...p, error_code: 'x' })],
    ['expired', 'expired with a subscription status', (p) => ({ ...p, subscription_status: 'active' })],
    ['expired', 'expired with modules', (p) => ({ ...p, modules: ['pos'] })],
    ['expired', 'expired with limits', (p) => ({ ...p, limits: { seats: 1 } })],
    ['expired', 'expired without dates', (p) => ({ ...p, current_period_end: null, grace_until: null })],
    ['suspended', 'suspended with modules', (p) => ({ ...p, modules: ['pos'] })],
    ['suspended', 'suspended with dates', (p) => ({ ...p, current_period_end: PERIOD_END })],
    ['none', 'none with limits', (p) => ({ ...p, limits: { seats: 1 } })],
    ['none', 'none with a grace date', (p) => ({ ...p, grace_until: GRACE_END })],
    ['error', 'error without its code', (p) => ({ ...p, error_code: null })],
    ['error', 'error with modules', (p) => ({ ...p, modules: ['pos'] })],
    ['error', 'error with dates', (p) => ({ ...p, grace_until: GRACE_END })],
    ['none', 'a lifetime over 10 minutes', (p) => ({ ...p, expires_at: new Date(Date.parse(p.issued_at) + 10 * 60_000 + 1).toISOString() })],
    ['none', 'an expiry that is not after issuing', (p) => ({ ...p, expires_at: p.issued_at })],
  ];

  it.each(contradictions)('%s: refuses %s', (name, _what, mutate) => {
    const good = licenseCheckPayload(answers[name], ctx);
    expect(() => signLicenseCheck(good, signer)).not.toThrow(); // control: only the mutation is wrong
    expect(() => signLicenseCheck(mutate(good), signer)).toThrow(TypeError);
  });

  // What the client gets when the kit refuses what we hold: a signed `error`, never a throw.
  describe('signCheck', () => {
    const asActive = (patch: Record<string, unknown>) => ({ ...answers['active (active)'], ...patch }) as LicenseCheck;
    const refused: Array<[string, LicenseCheck]> = [
      ['a fractional limit', asActive({ limits: { seats: 1.5 } })],
      ['a negative limit', asActive({ limits: { seats: -1 } })],
      ['a status outside trial, active and past_due', asActive({ subscriptionStatus: 'cancelled' })],
      // A grace of 4M days is a valid Date but its ISO string has a 6-digit year, which the kit refuses.
      ['a grace date beyond year 9999', asActive({ graceUntil: new Date(Date.parse(PERIOD_END) + 4_000_000 * 86_400_000).toISOString() })],
    ];

    it.each(refused)('%s: signed error with no modules or limits, only the code logged', (_what, result) => {
      const logged: string[] = [];
      const out = signCheck(result, ctx, signer, (code) => logged.push(code));
      expect(out).toMatchObject({ status: 'error', code: CHECK_INVALID });
      expect(out.signed.payload).toMatchObject({
        result: 'error',
        error_code: CHECK_INVALID,
        subscription_status: null,
        modules: [],
        limits: {},
        current_period_end: null,
        grace_until: null,
      });
      expect(logged).toEqual([CHECK_INVALID]);
    });

    it('leaves an answer the kit accepts alone', () => {
      const out = signCheck(answers['active (active)'], ctx, signer);
      expect(out.status).toBe('active');
      expect(out.signed.payload.result).toBe('active');
    });

    it('does not swallow a failure that is not about the answer (an unreadable key)', () => {
      expect(() => signCheck(answers.none, ctx, { keyId: 'k1', privateKeyPem: 'not a key' })).toThrow();
    });

    // 0.5.2's copyJson refuses a non-finite number with an unprefixed TypeError. We never build
    // one (evaluate() rejects it first), so it is our bug: it propagates and is not logged.
    it.each([['NaN', NaN], ['Infinity', Infinity]])('a %s limit is not swallowed: it propagates and nothing is logged', (_n, bad) => {
      const logged: string[] = [];
      const call = () => signCheck(asActive({ limits: { seats: bad } }), ctx, signer, (c) => logged.push(c));
      expect(call).toThrow(TypeError);
      expect(call).toThrow('non-finite number');
      expect(logged).toEqual([]);
    });

    // The filter is the "signLicenseCheck: " prefix on a TypeError, nothing wider.
    it.each([
      ['a TypeError without the kit prefix', () => new TypeError('x')],
      ['a RangeError', () => new RangeError('Invalid time value')],
      ['a TypeError whose message only contains the prefix', () => new TypeError('wrapped: signLicenseCheck: x')],
      // Prefix but not a TypeError: pins the instanceof half of the filter.
      ['a RangeError with the kit prefix', () => new RangeError('signLicenseCheck: x')],
      ['an Error with the kit prefix', () => new Error('signLicenseCheck: x')],
    ])('does not swallow %s: it propagates and nothing is logged', (_what, make) => {
      const boom = make();
      const throwing = {
        keyId: 'k1',
        get privateKeyPem(): string {
          throw boom;
        },
      };
      const logged: string[] = [];
      expect(() => signCheck(answers.none, ctx, throwing, (c) => logged.push(c))).toThrow(boom);
      expect(logged).toEqual([]);
    });
  });

  // evaluate() must test the date before formatting it: toISOString() throws a RangeError on an Invalid Date.
  it('evaluate() answers license_check_invalid, not a RangeError, for an invalid period end', async () => {
    const sub = { id: 's1', status: 'active', currentPeriodEnd: new Date(NaN) };
    const rows = Promise.resolve([sub]);
    const tx = { select: () => ({ from: () => ({ where: () => rows }) }) };
    const svc = new HostedApiService(null as never, null as never, null as never);
    const out = await (svc as unknown as { evaluate: (...a: unknown[]) => Promise<LicenseCheck> }).evaluate(tx, 'p', 7, 'c', null, {});
    expect(out).toEqual({ status: 'error', code: CHECK_INVALID });
  });

  it('our lifetime is exactly the kit\'s maximum', () => {
    const p = licenseCheckPayload(answers.none, ctx);
    expect(Date.parse(p.expires_at) - Date.parse(p.issued_at)).toBe(10 * 60_000);
  });
});
