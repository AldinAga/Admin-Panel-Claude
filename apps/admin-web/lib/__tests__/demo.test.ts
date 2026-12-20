import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api';
import {
  attemptFor,
  blockLines,
  classifyDemoError,
  demoCreateSchema,
  formatBelgrade,
  limitReached,
  newKey,
  type DemoConfig,
} from '@/lib/demo';

const config = (over: Partial<{ allowed: boolean; misconfigured: boolean; max: number | null; blocked: boolean; reason: string }> = {}): DemoConfig => ({
  mail: { allowed: over.allowed ?? false, misconfigured: over.misconfigured ?? false },
  fiscal: { blocked: over.blocked ?? false, reason: over.reason ?? 'not_implemented' },
  limit: { max: over.max === undefined ? null : over.max },
});

describe('blockLines (text comes only from GET config)', () => {
  it('mail allowed: one approved address, and no address is shown', () => {
    const lines = blockLines(config({ allowed: true }));
    expect(lines[0]).toBe('E-mail iz demoa ide samo na jednu adresu koju je odobrio vlasnik');
    expect(lines.join(' ')).not.toMatch(/@/);
  });
  it('mail not allowed: off', () => {
    expect(blockLines(config({ allowed: false }))[0]).toBe('E-mail iz demoa je isključen');
  });
  it('misconfigured wins over allowed', () => {
    expect(blockLines(config({ allowed: true, misconfigured: true }))[0]).toBe('E-mail iz demoa je isključen (podešavanje nije ispravno)');
  });
  it('always says push and webhook are not sent', () => {
    expect(blockLines(config())).toContain('Push i webhook se u demou ne šalju.');
  });
  it('never claims the fiscal block while the server says not_implemented', () => {
    const lines = blockLines(config({ blocked: false, reason: 'not_implemented' }));
    expect(lines).toContain('Fiskal u demou nije potvrđen kao blokiran');
    expect(lines.join(' ')).not.toMatch(/je blokiran/);
  });
  it('names no environment variable', () => {
    expect(blockLines(config({ allowed: true })).join(' ')).not.toMatch(/[A-Z]{3,}_[A-Z_]+/);
  });
});

describe('limitReached', () => {
  it('is reached at the maximum and over it', () => {
    expect(limitReached(config({ max: 3 }), 2)).toBe(false);
    expect(limitReached(config({ max: 3 }), 3)).toBe(true);
    expect(limitReached(config({ max: 3 }), 4)).toBe(true);
  });
  it('null maximum or unknown config means no limit', () => {
    expect(limitReached(config({ max: null }), 99)).toBe(false);
    expect(limitReached(undefined, 99)).toBe(false);
  });
});

describe('classifyDemoError', () => {
  const api = (status: number, code: string, message: string) => new ApiError(status, code, message);
  it('404 says the demo is gone and refreshes the list', () => {
    expect(classifyDemoError(api(404, 'demo_not_found', 'Restoran nije pronađen.'))).toMatchObject({
      kind: 'gone',
      message: 'Demo restoran više ne postoji.',
      refresh: true,
    });
  });
  it('409 shows a fixed message, never the server text, and refreshes', () => {
    expect(classifyDemoError(api(409, 'demo_conflict', 'Samo demo restoran može da se obriše.'))).toMatchObject({
      kind: 'conflict',
      message: 'Radnja nije dozvoljena za ovaj restoran.',
      refresh: true,
    });
  });
  it('503 and not-configured stay generic', () => {
    expect(classifyDemoError(api(503, 'demo_unavailable', 'x')).message).toBe('Demo administracija nije dostupna');
    expect(classifyDemoError(api(503, 'demo_not_configured', 'x')).message).toBe('Demo administracija nije podešena');
  });
  it('a 5xx and a network failure are retryable and keep the idempotency key', () => {
    expect(classifyDemoError(api(502, 'demo_upstream_error', 'x'))).toMatchObject({ kind: 'retry', message: 'Nije uspelo, probajte ponovo', keepKey: true });
    expect(classifyDemoError(new TypeError('Failed to fetch'))).toMatchObject({ kind: 'retry', keepKey: true });
  });
  it('a definite client error drops the key', () => {
    expect(classifyDemoError(api(400, 'demo_bad_request', 'x')).keepKey).toBe(false);
    expect(classifyDemoError(api(409, 'demo_conflict', 'x')).keepKey).toBe(false);
  });
});

describe('idempotency key', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the same attempt reuses its key, a different one gets a new key', () => {
    const first = attemptFor(null, 'Demo A');
    expect(attemptFor(first, 'Demo A').key).toBe(first.key);
    expect(attemptFor(first, 'Demo B').key).not.toBe(first.key);
  });

  it('is a v4 UUID, also where crypto.randomUUID does not exist (plain HTTP staging)', () => {
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) });
    const key = newKey();
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newKey()).not.toBe(key);
  });
});

describe('formatBelgrade', () => {
  it('shows Belgrade wall time in summer (UTC+2) and winter (UTC+1)', () => {
    expect(formatBelgrade('2026-07-01T10:30:00.000Z')).toBe('01.07.2026 12:30');
    expect(formatBelgrade('2026-12-20T23:30:00.000Z')).toBe('21.12.2026 00:30');
  });
  it('shows a dash for nothing and the raw text for rubbish', () => {
    expect(formatBelgrade(null)).toBe('—');
    expect(formatBelgrade('nope')).toBe('nope');
  });
});

describe('demoCreateSchema', () => {
  it('a replay has no credentials', () => {
    const out = demoCreateSchema.parse({ replayed: true, tenant: { id: 'x' } });
    expect('password' in out).toBe(false);
  });
  it('a fresh create carries the credentials', () => {
    const out = demoCreateSchema.parse({
      replayed: false,
      tenantId: 't',
      name: 'n',
      ownerEmail: 'a@b.c',
      password: 'p',
      employees: [{ code: 'K', name: 'M', role: 'waiter', pin: '1234' }],
    });
    expect('password' in out && out.password).toBe('p');
  });
});
