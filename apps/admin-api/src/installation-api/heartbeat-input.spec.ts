import { DomainError } from '../common/errors';
import type { MetricType } from '../products/manifest';
import { parseHeartbeat } from './heartbeat-input';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const parse = (body: unknown, types: MetricType[] = []) => parseHeartbeat(body, types, NOW);
const refused = (body: unknown, code?: string, types: MetricType[] = []) => {
  try {
    parse(body, types);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).status).toBe(422);
    if (code) expect((err as DomainError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${JSON.stringify(body).slice(0, 80)} to be refused`);
};
const num = (key: string): MetricType => ({ key, name: key, type: 'number' });
const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}`, 1]));
const declared = (n: number) => Array.from({ length: n }, (_, i) => num(`m${i}`));

describe('parseHeartbeat', () => {
  it('accepts a bare {version} (what deployed gateways send)', () => {
    const r = parse({ version: '1.4.2' });
    expect(r.fields).toEqual({ version: '1.4.2' });
    expect(r.metrics).toEqual({});
    expect(r.dropped).toBe(0);
  });

  it('accepts every field of the wire contract and normalises timestamps', () => {
    const r = parse({
      version: '1.4.2',
      protocolVersion: 3,
      uptimeSec: 86400,
      services: { api: 'ok', printer: 'degraded', 'a.b-c_1': 'down' },
      lastBackupAt: '2026-12-07T01:00:00Z',
      errorCount: 2,
      updateResult: { status: 'failed', version: '1.5.0', reason: 'health check timeout', at: '2026-12-07T02:10:00+01:00' },
      metrics: { orders_open: 4 },
    }, [num('orders_open')]);
    expect(r.fields.protocolVersion).toBe(3);
    expect(r.fields.uptimeSec).toBe(86400);
    expect(r.fields.services).toEqual({ api: 'ok', printer: 'degraded', 'a.b-c_1': 'down' });
    expect(r.fields.lastBackupAt).toEqual(new Date('2026-12-07T01:00:00Z'));
    expect(r.fields.errorCount).toBe(2);
    expect(r.fields.updateResult).toEqual({ status: 'failed', version: '1.5.0', reason: 'health check timeout', at: '2026-12-07T01:10:00.000Z' });
    expect(r.metrics).toEqual({ orders_open: 4 });
  });

  it('refuses an unknown top-level field with unknown_field', () => {
    refused({ version: '1', channel: 'beta' }, 'unknown_field');
  });

  it.each([
    ['version missing', {}],
    ['version empty', { version: ' ' }],
    ['version 65 chars', { version: 'v'.repeat(65) }],
  ])('version: %s is refused', (_l, body) => refused(body));
  it('version of 64 chars is accepted', () => {
    expect(parse({ version: 'v'.repeat(64) }).fields.version).toHaveLength(64);
  });

  it.each([
    [{ protocolVersion: 1 }, true], [{ protocolVersion: 1000000 }, true], [{ protocolVersion: 0 }, false],
    [{ protocolVersion: 1000001 }, false], [{ protocolVersion: 1.5 }, false], [{ protocolVersion: '3' }, false],
    [{ uptimeSec: 0 }, true], [{ uptimeSec: 315360000 }, true], [{ uptimeSec: -1 }, false], [{ uptimeSec: 315360001 }, false],
    [{ errorCount: 0 }, true], [{ errorCount: 1000000 }, true], [{ errorCount: -1 }, false],
    [{ errorCount: 2.5 }, false],
  ])('integer bounds %j accepted=%s', (extra, ok) => {
    const body = { version: '1', ...extra };
    if (ok) expect(parse(body).fields).toMatchObject(extra);
    else refused(body);
  });

  it('clamps an errorCount above the contract maximum instead of refusing the beat', () => {
    expect(parse({ version: '1', errorCount: 1000001 }).fields.errorCount).toBe(1000000);
    expect(parse({ version: '1', errorCount: Number.MAX_SAFE_INTEGER }).fields.errorCount).toBe(1000000);
  });
  it('refuses a NUL in version (a required field)', () => refused({ version: '1\u0000' }));

  describe('services', () => {
    it('accepts 20 keys and refuses 21', () => {
      const svc = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, 'ok']));
      expect(Object.keys(parse({ version: '1', services: svc(20) }).fields.services!)).toHaveLength(20);
      refused({ version: '1', services: svc(21) });
    });
    it('refuses a bad state, a bad key and a non-object', () => {
      refused({ version: '1', services: { api: 'fine' } });
      refused({ version: '1', services: { 'Api': 'ok' } });
      refused({ version: '1', services: { ['a'.repeat(65)]: 'ok' } });
      refused({ version: '1', services: ['ok'] });
    });
  });

  describe('timestamps', () => {
    it('accepts 4 min in the future and refuses 6 min with invalid_timestamp', () => {
      expect(parse({ version: '1', lastBackupAt: new Date(NOW + 4 * 60_000).toISOString() }).fields.lastBackupAt).toBeInstanceOf(Date);
      refused({ version: '1', lastBackupAt: new Date(NOW + 6 * 60_000).toISOString() }, 'invalid_timestamp');
      refused({ version: '1', updateResult: { status: 'succeeded', at: new Date(NOW + 6 * 60_000).toISOString() } }, 'invalid_timestamp');
    });
    it('refuses a timestamp without an offset, a date only and garbage', () => {
      refused({ version: '1', lastBackupAt: '2026-12-07T01:00:00' }, 'invalid_timestamp');
      refused({ version: '1', lastBackupAt: '2026-12-07' }, 'invalid_timestamp');
      refused({ version: '1', lastBackupAt: 'yesterday' }, 'invalid_timestamp');
      refused({ version: '1', lastBackupAt: 1765000000 }, 'invalid_timestamp');
    });
  });

  describe('updateResult', () => {
    const at = '2026-12-07T02:10:00Z';
    it('accepts every status and refuses an unknown one', () => {
      for (const status of ['succeeded', 'failed', 'rolled_back', 'skipped']) expect(parse({ version: '1', updateResult: { status, at } }).fields.updateResult!.status).toBe(status);
      refused({ version: '1', updateResult: { status: 'pending', at } });
    });
    it('requires "at", refuses extra keys and a reason over 500 chars', () => {
      refused({ version: '1', updateResult: { status: 'failed' } });
      refused({ version: '1', updateResult: { status: 'failed', at, extra: 1 } }, 'unknown_field');
      expect(parse({ version: '1', updateResult: { status: 'failed', at, reason: 'r'.repeat(500) } }).fields.updateResult!.reason).toHaveLength(500);
    });
    it('drops a reason over 500 chars or holding NUL, and a NUL version, counting each, and keeps the beat', () => {
      const r1 = parse({ version: '1', updateResult: { status: 'failed', at, reason: 'r'.repeat(501) } });
      expect(r1.fields.updateResult).toEqual({ status: 'failed', at: new Date(at).toISOString() });
      expect(r1.dropped).toBe(1);
      const r2 = parse({ version: '1', updateResult: { status: 'failed', at, reason: 'a\u0000b', version: '2\u0000' } });
      expect(r2.fields.updateResult).toEqual({ status: 'failed', at: new Date(at).toISOString() });
      expect(r2.dropped).toBe(2);
    });
  });

  describe('metrics', () => {
    it('drops a string metric holding NUL and counts it', () => {
      const r = parse({ version: '1', metrics: { mode: 'a\u0000b', ok: 'fine' } }, [{ key: 'mode', name: 'm', type: 'string' }, { key: 'ok', name: 'o', type: 'string' }]);
      expect(r.metrics).toEqual({ ok: 'fine' });
      expect(r.dropped).toBe(1);
    });
    it('drops an undeclared key and counts it', () => {
      const r = parse({ version: '1', metrics: { orders_open: 4, secret: 9 } }, [num('orders_open')]);
      expect(r.metrics).toEqual({ orders_open: 4 });
      expect(r.dropped).toBe(1);
    });
    it('drops a declared number given a string, keeps a declared boolean and string', () => {
      const types: MetricType[] = [num('a'), { key: 'on', name: 'on', type: 'boolean' }, { key: 'mode', name: 'mode', type: 'string' }];
      const r = parse({ version: '1', metrics: { a: '5', on: true, mode: 'x' } }, types);
      expect(r.metrics).toEqual({ on: true, mode: 'x' });
      expect(r.dropped).toBe(1);
    });
    it('drops a boolean given for a declared number', () => {
      const r = parse({ version: '1', metrics: { a: true } }, [num('a')]);
      expect(r.metrics).toEqual({});
      expect(r.dropped).toBe(1);
    });
    it('keeps 50 keys', () => {
      const r = parse({ version: '1', metrics: keys(50) }, declared(50));
      expect(Object.keys(r.metrics)).toHaveLength(50);
      expect(r.dropped).toBe(0);
    });
    it('51 keys: metrics become {} and all 51 are counted as dropped', () => {
      const r = parse({ version: '1', metrics: keys(51) }, declared(51));
      expect(r.metrics).toEqual({});
      expect(r.dropped).toBe(51);
    });
    it('a metrics object over 4096 bytes becomes {} and every key is counted', () => {
      const big = { a: 'x'.repeat(4090), b: 'y' };
      expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(4096);
      const r = parse({ version: '1', metrics: big }, [{ key: 'a', name: 'a', type: 'string' }, { key: 'b', name: 'b', type: 'string' }]);
      expect(r.metrics).toEqual({});
      expect(r.dropped).toBe(2);
    });
    it('a metrics object of exactly 4096 bytes is kept', () => {
      const pad = 4096 - Buffer.byteLength(JSON.stringify({ a: '' }));
      const ok = { a: 'x'.repeat(pad) };
      expect(Buffer.byteLength(JSON.stringify(ok))).toBe(4096);
      expect(parse({ version: '1', metrics: ok }, [{ key: 'a', name: 'a', type: 'string' }]).metrics).toEqual(ok);
    });
    it('everything is dropped when the product declares no metric types', () => {
      const r = parse({ version: '1', metrics: { a: 1 } }, []);
      expect(r.metrics).toEqual({});
      expect(r.dropped).toBe(1);
    });
    it('refuses metrics that is not an object', () => {
      refused({ version: '1', metrics: [1] });
      refused({ version: '1', metrics: 'x' });
    });
  });
});
