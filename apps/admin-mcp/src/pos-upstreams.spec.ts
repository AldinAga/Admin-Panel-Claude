import { PosConfigError, PosRegistry, isPlainHttpHost, loadPosUpstreams, parsePosUpstreams } from './pos-upstreams';

const K1 = 'mk_PosKeyOneNotReal0123456789abcdef';
const K2 = 'mk_PosKeyTwoNotReal0123456789abcdef';
const entry = (over: Record<string, unknown> = {}) => ({ name: 'Bella Vista', url: 'https://pos.bella.example', key: K1, ...over });
const list = (...e: unknown[]) => JSON.stringify(e);
const failure = (text: string): string => {
  try {
    parsePosUpstreams(text);
  } catch (err) {
    expect(err).toBeInstanceOf(PosConfigError);
    return (err as Error).message;
  }
  throw new Error('expected a PosConfigError');
};

describe('validating the list of POS restaurants', () => {
  it('accepts https anywhere, and http only for localhost and private or link-local addresses', () => {
    const r = parsePosUpstreams(
      list(
        entry(),
        entry({ name: 'Nas', url: 'http://192.168.1.199:3000', key: K2 }),
        entry({ name: 'Deset', url: 'http://10.0.0.5', key: K2 }),
        entry({ name: 'Lokalni', url: 'http://localhost:3000/', key: K2 }),
        entry({ name: 'Loop', url: 'http://127.0.0.1:3000', key: K2 }),
        entry({ name: 'Dvanaest', url: 'http://172.16.4.2', key: K2 }),
        entry({ name: 'Link', url: 'http://169.254.1.1', key: K2 }),
        entry({ name: 'V6', url: 'http://[::1]:3000', key: K2 }),
        entry({ name: 'V6 link', url: 'http://[fe80::1]:3000', key: K2 }),
      ),
    );
    expect(r.map((x) => x.url)).toEqual(['https://pos.bella.example', 'http://192.168.1.199:3000', 'http://10.0.0.5', 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://172.16.4.2', 'http://169.254.1.1', 'http://[::1]:3000', 'http://[fe80::1]:3000']);
  });

  it.each(['pos.bella.example', 'pos-staging.example.rs', 'pos-api', 'pos.lan', 'localhost.evil.example', '8.8.8.8', '172.32.0.1', '11.0.0.1', '192.169.0.1', 'stagingpos.example.rs'])('refuses plain http for the host %s', (host) => {
    expect(isPlainHttpHost(host)).toBe(false);
    expect(failure(list(entry({ url: `http://${host}` })))).toContain('plain http');
  });

  it('refuses a broken file, an empty list, unknown fields and duplicate names in any case', () => {
    expect(failure('not json')).toContain('not valid JSON');
    expect(failure('[]')).toContain('non-empty');
    expect(failure('{}')).toContain('non-empty');
    expect(failure(list(entry({ extra: 1 })))).toContain('unknown field');
    expect(failure(list(entry(), entry({ name: 'bella  VISTA', key: K2 })))).toContain('unique');
    expect(failure(list(entry({ name: '' })))).toContain('name');
  });

  it('refuses a key that is not a POS key, an address with credentials or a path, and names that look like secrets', () => {
    expect(failure(list(entry({ key: 'pk_NotAPosKey0123456789abcdef' })))).toContain('mk_');
    expect(failure(list(entry({ key: 'mk_short' })))).toContain('mk_');
    expect(failure(list(entry({ url: 'https://user:pass@pos.example' })))).toContain('user name');
    expect(failure(list(entry({ url: 'https://pos.example/api/v1' })))).toContain('address only');
    expect(failure(list(entry({ url: 'ftp://pos.example' })))).toContain('https');
    expect(failure(list(entry({ url: 'nonsense' })))).toContain('valid URL');
    expect(failure(list(entry({ name: K1 })))).toContain('not a key');
  });

  it('never puts a key or an address into an error message', () => {
    const bad = [entry({ url: 'http://pos.public.example', key: K1 }), entry({ name: 'X', key: 'mk_ShortKey', url: 'https://secret-host.example' }), entry({ url: 'https://u:p@secret-host.example' })];
    for (const b of bad) {
      const msg = failure(list(b));
      for (const secret of [K1, 'mk_ShortKey', 'pos.public.example', 'secret-host.example', 'u:p']) expect(msg).not.toContain(secret);
    }
  });
});

describe('loading the file', () => {
  it('reads and validates it, and only warns about open permissions', () => {
    const warnings: string[] = [];
    const r = loadPosUpstreams('/run/secrets/pos.json', { readFile: () => list(entry()), statMode: () => 0o644, platform: 'linux', warn: (l) => void warnings.push(l) });
    expect(r).toHaveLength(1);
    expect(warnings).toEqual([expect.stringContaining('chmod 600')]);
    const quiet: string[] = [];
    loadPosUpstreams('/x', { readFile: () => list(entry()), statMode: () => 0o600, platform: 'linux', warn: (l) => void quiet.push(l) });
    expect(quiet).toEqual([]);
  });

  it('says only that the file cannot be read, without its path or content', () => {
    try {
      loadPosUpstreams('/very/secret/path.json', {
        readFile: () => {
          throw new Error('ENOENT /very/secret/path.json');
        },
      });
      throw new Error('expected failure');
    } catch (err) {
      expect((err as Error).message).not.toContain('/very/secret');
      expect(err).toBeInstanceOf(PosConfigError);
    }
  });
});

describe('choosing a restaurant by name', () => {
  const reg = new PosRegistry(parsePosUpstreams(list(entry(), entry({ name: 'Bella Notte', url: 'https://notte.example', key: K2 }), entry({ name: 'Konoba', url: 'https://konoba.example', key: K2 }))));

  it('resolveExact takes the full name in any case and refuses a part, listing the names', () => {
    expect(reg.resolveExact('  bella VISTA ')).toMatchObject({ ok: true, upstream: { name: 'Bella Vista' } });
    const part = reg.resolveExact('notte');
    expect(part).toMatchObject({ ok: false, code: 'restaurant_unknown' });
    expect(part.ok ? '' : part.message).toContain('Bella Vista, Bella Notte, Konoba');
    expect(reg.resolveExact('')).toMatchObject({ ok: false });
  });

  it('matches a full name in any case and a part that fits exactly one restaurant', () => {
    expect(reg.resolve('bella vista')).toMatchObject({ ok: true, upstream: { name: 'Bella Vista' } });
    expect(reg.resolve('  KONOBA ')).toMatchObject({ ok: true, upstream: { name: 'Konoba' } });
    expect(reg.resolve('notte')).toMatchObject({ ok: true, upstream: { name: 'Bella Notte' } });
  });

  it('refuses an ambiguous part and lists the names it could mean', () => {
    const r = reg.resolve('bella');
    expect(r).toMatchObject({ ok: false, code: 'restaurant_ambiguous' });
    expect((r as { message: string }).message).toContain('Bella Vista');
    expect((r as { message: string }).message).toContain('Bella Notte');
    expect((r as { message: string }).message).not.toContain('Konoba');
  });

  it('refuses an unknown or empty name and lists all names, never an address or a key', () => {
    for (const q of ['Nepoznat', '', '   ']) {
      const r = reg.resolve(q);
      expect(r).toMatchObject({ ok: false, code: 'restaurant_unknown' });
      const m = (r as { message: string }).message;
      expect(m).toContain('Bella Vista, Bella Notte, Konoba');
      for (const secret of [K1, K2, 'example', 'https']) expect(m).not.toContain(secret);
    }
  });

  it('exposes only names', () => {
    expect(reg.names()).toEqual(['Bella Vista', 'Bella Notte', 'Konoba']);
    expect(JSON.stringify(reg.names())).not.toContain('mk_');
  });
});
