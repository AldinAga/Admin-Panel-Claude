import { randomBytes, randomInt } from 'node:crypto';
import { parseAlertConfig } from './alerts/alert-config';
import { assertProductionConfig, isExactProxyList, isLocalDbHost, productionGateProblems } from './production-gate';

// What infra/production/docker-compose.yml plus app.env give the API and the worker. Built at run time, so no
// secret-like literal sits in the source. It is the positive control for every refusal below.
// A token of the real shape (<digits>:<url-safe secret>), random per run so it is never a literal in the source.
const GOOD_TOKEN = `${randomInt(100000000, 999999999)}:${randomBytes(26).toString('base64url')}`;
const goodEnv = (): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  ADMIN_DEPLOY_ENV: 'production',
  DATABASE_URL: `postgres://admin_panel:${randomBytes(24).toString('hex')}@postgres:5432/admin_panel`,
  SIGNING_KEYS_DIR: '/var/lib/admin-panel/keys',
  TRUST_PROXY: '172.30.98.10,172.30.98.11',
  TRUST_CF_CONNECTING_IP: 'true',
  ALERT_PROVIDER: 'telegram',
  TELEGRAM_BOT_TOKEN: GOOD_TOKEN,
  TELEGRAM_CHAT_ID: '-1001234567890',
  BILLING_AUTO_INVOICE: 'false',
});

// [rule, environment overrides, the variable the message must name, a value that must NOT appear in the message].
// Each row is also a mutant: removing the matching check in production-gate.ts turns that row red.
const RULES: Array<[string, NodeJS.ProcessEnv, string, string]> = [
  ['DATABASE_URL: .env.example default (postgres:postgres@localhost)', { DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/admin_panel' }, 'DATABASE_URL', 'postgres:postgres'],
  ['DATABASE_URL: short password', { DATABASE_URL: 'postgres://admin_panel:s3cretshort@postgres:5432/admin_panel' }, 'DATABASE_URL', 's3cretshort'],
  ['DATABASE_URL: default superuser with a long password', { DATABASE_URL: `postgres://postgres:${'a1b2c3d4'.repeat(4)}@postgres:5432/admin_panel` }, 'DATABASE_URL', 'a1b2c3d4a1b2c3d4'],
  ['DATABASE_URL: localhost', { DATABASE_URL: `postgres://admin_panel:${'f0e1d2c3'.repeat(4)}@localhost:5432/admin_panel` }, 'DATABASE_URL', 'f0e1d2c3f0e1d2c3'],
  ['DATABASE_URL: test database', { DATABASE_URL: `postgres://admin_panel:${'9a8b7c6d'.repeat(4)}@postgres:5432/admin_panel_test` }, 'DATABASE_URL', '9a8b7c6d9a8b7c6d'],
  ['DATABASE_URL: not a URL', { DATABASE_URL: 'not a url, hunter2hunter2' }, 'DATABASE_URL', 'hunter2hunter2'],
  ['DATABASE_URL: missing', { DATABASE_URL: undefined }, 'DATABASE_URL', 'undefined'],
  // Effective connection values as node-postgres resolves them (query parameters beat the authority and path, empty parts fall back to PG* variables).
  ['DATABASE_URL: ?host=127.0.0.1 overrides a remote authority (mutant: check only url.hostname)', { DATABASE_URL: `postgres://admin_panel:${'1a2b3c4d'.repeat(4)}@db.example/admin_panel?host=127.0.0.1` }, 'DATABASE_URL', '1a2b3c4d1a2b3c4d'],
  ['DATABASE_URL: ?hostaddr=127.0.0.2 (pg ignores hostaddr, so it is refused as confusing)', { DATABASE_URL: `postgres://admin_panel:${'2b3c4d5e'.repeat(4)}@db.example/admin_panel?hostaddr=127.0.0.2` }, 'DATABASE_URL', '2b3c4d5e2b3c4d5e'],
  ['DATABASE_URL: ?host= unix socket directory', { DATABASE_URL: `postgres://admin_panel:${'3c4d5e6f'.repeat(4)}@db.example/admin_panel?host=%2Fvar%2Frun%2Fpostgresql` }, 'DATABASE_URL', 'var/run/postgresql'],
  ['DATABASE_URL: ?host= abstract unix socket', { DATABASE_URL: `postgres://admin_panel:${'4d5e6f70'.repeat(4)}@db.example/admin_panel?host=%40dbsock` }, 'DATABASE_URL', 'dbsock'],
  ['DATABASE_URL: authority host is a socket path', { DATABASE_URL: `postgres://admin_panel:${'5e6f7081'.repeat(4)}@%2Fvar%2Frun%2Fpg/admin_panel` }, 'DATABASE_URL', 'run/pg'],
  ['DATABASE_URL: localhost with a trailing dot', { DATABASE_URL: `postgres://admin_panel:${'6f708192'.repeat(4)}@localhost.:5432/admin_panel` }, 'DATABASE_URL', '6f7081926f708192'],
  ['DATABASE_URL: name under .localhost', { DATABASE_URL: `postgres://admin_panel:${'708192a3'.repeat(4)}@db.localhost/admin_panel` }, 'DATABASE_URL', '708192a3708192a3'],
  ['DATABASE_URL: 127.0.0.2', { DATABASE_URL: `postgres://admin_panel:${'8192a3b4'.repeat(4)}@127.0.0.2/admin_panel` }, 'DATABASE_URL', '8192a3b48192a3b4'],
  ['DATABASE_URL: 127.1 short form', { DATABASE_URL: `postgres://admin_panel:${'92a3b4c5'.repeat(4)}@127.1/admin_panel` }, 'DATABASE_URL', '92a3b4c592a3b4c5'],
  ['DATABASE_URL: unspecified address 0.0.0.0', { DATABASE_URL: `postgres://admin_panel:${'a3b4c5d6'.repeat(4)}@0.0.0.0/admin_panel` }, 'DATABASE_URL', 'a3b4c5d6a3b4c5d6'],
  ['DATABASE_URL: [::1]', { DATABASE_URL: `postgres://admin_panel:${'b4c5d6e7'.repeat(4)}@[::1]/admin_panel` }, 'DATABASE_URL', 'b4c5d6e7b4c5d6e7'],
  ['DATABASE_URL: ?host=::1 (query, no brackets)', { DATABASE_URL: `postgres://admin_panel:${'c5d6e7f8'.repeat(4)}@db.example/admin_panel?host=::1` }, 'DATABASE_URL', 'c5d6e7f8c5d6e7f8'],
  ['DATABASE_URL: [0:0:0:0:0:0:0:1] long form', { DATABASE_URL: `postgres://admin_panel:${'d6e7f809'.repeat(4)}@[0:0:0:0:0:0:0:1]/admin_panel` }, 'DATABASE_URL', 'd6e7f809d6e7f809'],
  ['DATABASE_URL: [::] unspecified', { DATABASE_URL: `postgres://admin_panel:${'e7f8091a'.repeat(4)}@[::]/admin_panel` }, 'DATABASE_URL', 'e7f8091ae7f8091a'],
  ['DATABASE_URL: [::ffff:127.0.0.1] mapped loopback', { DATABASE_URL: `postgres://admin_panel:${'f8091a2b'.repeat(4)}@[::ffff:127.0.0.1]/admin_panel` }, 'DATABASE_URL', 'f8091a2bf8091a2b'],
  ['DATABASE_URL: two hosts, one is loopback', { DATABASE_URL: `postgres://admin_panel:${'091a2b3c'.repeat(4)}@db.example/admin_panel?host=db.example,127.0.0.1` }, 'DATABASE_URL', '091a2b3c091a2b3c'],
  ['DATABASE_URL: no host and PGHOST unset (falls back to localhost)', { DATABASE_URL: `postgres://admin_panel:${'1a2b3c4e'.repeat(4)}@/admin_panel`, PGHOST: undefined }, 'DATABASE_URL', '1a2b3c4e1a2b3c4e'],
  ['PGHOST: loopback used because DATABASE_URL has no host', { DATABASE_URL: `postgres:///admin_panel?user=admin_panel&password=${'2b3c4d5f'.repeat(4)}`, PGHOST: '127.0.0.1' }, 'PGHOST', '127.0.0.1'],
  ['DATABASE_URL: ?user=postgres overrides the authority user', { DATABASE_URL: `postgres://admin_panel:${'3c4d5e70'.repeat(4)}@db.example/admin_panel?user=postgres` }, 'DATABASE_URL', '3c4d5e703c4d5e70'],
  ['PGUSER: postgres used because DATABASE_URL has no user', { DATABASE_URL: `postgres://:${'4d5e6f81'.repeat(4)}@db.example/admin_panel`, PGUSER: 'postgres' }, 'PGUSER', '4d5e6f814d5e6f81'],
  ['DATABASE_URL: ?password= overrides a long authority password', { DATABASE_URL: `postgres://admin_panel:${'5e6f7082'.repeat(4)}@db.example/admin_panel?password=shortpw` }, 'DATABASE_URL', 'shortpw'],
  ['PGPASSWORD: short, used because DATABASE_URL has no password', { DATABASE_URL: 'postgres://admin_panel@db.example/admin_panel', PGPASSWORD: 'shortenv' }, 'PGPASSWORD', 'shortenv'],
  ['PGDATABASE: _test used because DATABASE_URL has no database', { DATABASE_URL: `postgres://admin_panel:${'8192a3b5'.repeat(4)}@db.example`, PGDATABASE: 'z_test' }, 'PGDATABASE', 'z_test'],  ['DATABASE_URL: ?hostaddr=10.0.0.7 beside a remote host (mutant: drop the hostaddr refusal)', { DATABASE_URL: `postgres://admin_panel:${'a1a2a3a4'.repeat(4)}@db.example/admin_panel?hostaddr=10.0.0.7` }, 'DATABASE_URL', 'a1a2a3a4a1a2a3a4'],
  ['DATABASE_URL: localhost with ?hostaddr=10.0.0.7 (pg connects to localhost)', { DATABASE_URL: `postgres://admin_panel:${'b1b2b3b4'.repeat(4)}@localhost/admin_panel?hostaddr=10.0.0.7` }, 'DATABASE_URL', 'b1b2b3b4b1b2b3b4'],
  ['DATABASE_URL: repeated ?host=, the LAST one wins (db.internal then 127.0.0.1)', { DATABASE_URL: `postgres://admin_panel:${'c1c2c3c4'.repeat(4)}@db.example/admin_panel?host=db.internal&host=127.0.0.1` }, 'DATABASE_URL', 'c1c2c3c4c1c2c3c4'],
  ['DATABASE_URL: repeated ?user=, the LAST one wins (admin_panel then postgres)', { DATABASE_URL: `postgres://admin_panel:${'d1d2d3d4'.repeat(4)}@db.example/admin_panel?user=admin_panel&user=postgres` }, 'DATABASE_URL', 'd1d2d3d4d1d2d3d4'],
  ['DATABASE_URL: repeated ?password=, the LAST one wins (long then short)', { DATABASE_URL: `postgres://admin_panel@db.example/admin_panel?password=${'e1e2e3e4'.repeat(4)}&password=lastshort` }, 'DATABASE_URL', 'lastshort'],
  ['PGDATABASE: _test is used although the URL has ?database=prod (pg ignores that parameter)', { DATABASE_URL: `postgres://admin_panel:${'f1f2f3f4'.repeat(4)}@db.internal?database=prod`, PGDATABASE: 'x_test' }, 'PGDATABASE', 'x_test'],
  ['DATABASE_URL: socket:// scheme (pg puts the path in the host and ?db= in the database)', { DATABASE_URL: `socket://admin_panel:${'1f2f3f4f'.repeat(4)}@db/var/run/postgresql?db=x` }, 'DATABASE_URL', '1f2f3f4f1f2f3f4f'],
  ['DATABASE_URL: no scheme (pg would read it as a relative URL on a dummy host)', { DATABASE_URL: `admin_panel:${'2f3f4f5f'.repeat(4)}@db.example/admin_panel` }, 'DATABASE_URL', '2f3f4f5f2f3f4f5f'],  ['SIGNING_KEYS_DIR: .env.example Windows path', { SIGNING_KEYS_DIR: 'D:/admin-panel/keys' }, 'SIGNING_KEYS_DIR', 'admin-panel/keys'],
  ['SIGNING_KEYS_DIR: .env.test.example keys-test', { SIGNING_KEYS_DIR: '/srv/keys-test' }, 'SIGNING_KEYS_DIR', '/srv/keys-test'],
  ['THROTTLE_MULTIPLIER: loosened', { THROTTLE_MULTIPLIER: '50' }, 'THROTTLE_MULTIPLIER', '50'],
  ['ADMIN_WEB_INSECURE_COOKIES: staging switch', { ADMIN_WEB_INSECURE_COOKIES: '1' }, 'ADMIN_WEB_INSECURE_COOKIES', '=1'],
  ['BILLING_EUR_CASH: on', { BILLING_EUR_CASH: 'true' }, 'BILLING_EUR_CASH', 'BILLING_EUR_CASH=true is on'],
  ['TRUST_PROXY: hop count', { TRUST_PROXY: '1', TRUST_CF_CONNECTING_IP: 'false' }, 'TRUST_PROXY', '"1"'],
  ['TRUST_PROXY: wide network', { TRUST_PROXY: '10.0.0.0/8', TRUST_CF_CONNECTING_IP: 'false' }, 'TRUST_PROXY', '10.0.0.0/8'],
  ['TRUST_PROXY: wildcard word', { TRUST_PROXY: 'true', TRUST_CF_CONNECTING_IP: 'false' }, 'TRUST_PROXY', '"true"'],
  ['TRUST_CF_CONNECTING_IP: true without TRUST_PROXY', { TRUST_PROXY: undefined }, 'TRUST_CF_CONNECTING_IP', 'zzz-no-value'],
  ['TELEGRAM_BOT_TOKEN: blank with ALERT_PROVIDER=telegram', { TELEGRAM_BOT_TOKEN: '  ', TELEGRAM_CHAT_ID: '12345' }, 'TELEGRAM_BOT_TOKEN', '12345'],
  ['TELEGRAM_CHAT_ID: empty with ALERT_PROVIDER=telegram', { TELEGRAM_CHAT_ID: '' }, 'TELEGRAM_CHAT_ID', GOOD_TOKEN],
  ['TELEGRAM_BOT_TOKEN: missing with ALERT_PROVIDER=telegram (mutant: skip the token check)', { TELEGRAM_BOT_TOKEN: undefined }, 'TELEGRAM_BOT_TOKEN', 'undefined'],
  ['TELEGRAM_CHAT_ID: missing with ALERT_PROVIDER=telegram (mutant: skip the chat check)', { TELEGRAM_CHAT_ID: undefined }, 'TELEGRAM_CHAT_ID', 'undefined'],
  ['TELEGRAM_BOT_TOKEN: wrong shape, no colon (mutant: drop the token shape check)', { TELEGRAM_BOT_TOKEN: 'nocolonSECRETtokenvalue' }, 'TELEGRAM_BOT_TOKEN', 'SECRETtokenvalue'],
  ['TELEGRAM_BOT_TOKEN: wrong shape, letters before the colon', { TELEGRAM_BOT_TOKEN: 'bot123:SECRETtokenvalue' }, 'TELEGRAM_BOT_TOKEN', 'SECRETtokenvalue'],
  ['TELEGRAM_CHAT_ID: wrong shape, a @channel name (mutant: drop the chat shape check)', { TELEGRAM_CHAT_ID: '@secretchannelname' }, 'TELEGRAM_CHAT_ID', 'secretchannelname'],
  ['TELEGRAM_CHAT_ID: wrong shape, digits and letters', { TELEGRAM_CHAT_ID: '12ab34' }, 'TELEGRAM_CHAT_ID', '12ab34'],
  // The alert provider must be telegram. Mutant: delete the effectiveAlertProvider branch from production-gate.ts.
  ['ALERT_PROVIDER: noop (production without alarms)', { ALERT_PROVIDER: 'noop' }, 'ALERT_PROVIDER', 'noop'],
  ['ALERT_PROVIDER: unset defaults to noop (mutant: only refuse when the variable is set)', { ALERT_PROVIDER: undefined }, 'ALERT_PROVIDER', 'undefined'],
  ['ALERT_PROVIDER: empty', { ALERT_PROVIDER: '' }, 'ALERT_PROVIDER', 'zzz-no-value'],
  ['ALERT_PROVIDER: unknown provider', { ALERT_PROVIDER: 'sms-SECRETVALUE' }, 'ALERT_PROVIDER', 'SECRETVALUE'],
  ['ALERT_PROVIDER: wrong case (the app accepts only the exact word)', { ALERT_PROVIDER: 'Telegram' }, 'ALERT_PROVIDER', 'Telegram'],
];

describe('production start gate (api, worker, migrate)', () => {
  it('passes a complete production configuration', () => {
    expect(productionGateProblems(goodEnv())).toEqual([]);
    expect(() => assertProductionConfig(goodEnv())).not.toThrow();
  });

  it('passes a production configuration with a working Telegram channel and exact /32 proxies', () => {
    const env = { ...goodEnv(), TRUST_PROXY: '172.30.98.10/32,fd00::1/128' };
    expect(productionGateProblems(env)).toEqual([]);
  });

  it('accepts a private chat id, a group id and a padded value (the app trims too)', () => {
    for (const TELEGRAM_CHAT_ID of ['12345', '-4567', '-1001234567890', ' 42 ']) {
      expect(productionGateProblems({ ...goodEnv(), TELEGRAM_CHAT_ID })).toEqual([]);
    }
    expect(productionGateProblems({ ...goodEnv(), TELEGRAM_BOT_TOKEN: `  ${GOOD_TOKEN} ` })).toEqual([]);
  });

  it('a noop provider is one problem naming ALERT_PROVIDER only, whatever the Telegram variables hold', () => {
    const problems = productionGateProblems({ ...goodEnv(), ALERT_PROVIDER: 'noop', TELEGRAM_BOT_TOKEN: 'junk', TELEGRAM_CHAT_ID: undefined });
    expect(problems).toHaveLength(1);
    expect(problems[0].startsWith('ALERT_PROVIDER')).toBe(true);
  });

  // The gate and the app read the provider through the same function: what the app would load as noop, the gate refuses.
  it('agrees with parseAlertConfig: a provider the gate lets through is one the app builds as telegram', () => {
    const cfg = parseAlertConfig(goodEnv());
    expect(cfg.provider).toBe('telegram');
    expect(cfg.telegram).not.toBeNull();
    expect(parseAlertConfig({}).provider).toBe('noop');
    expect(productionGateProblems({ ...goodEnv(), ALERT_PROVIDER: undefined }).length).toBeGreaterThan(0);
  });

  it.each(RULES)('refuses in production: %s', (_rule, overrides, name, secret) => {
    const env = { ...goodEnv(), ...overrides };
    const problems = productionGateProblems(env);
    expect(problems.some((p) => p.startsWith(name))).toBe(true);
    expect(() => assertProductionConfig(env)).toThrow(name);
    // The message names the variable and the rule, never the configured value.
    expect(problems.join('\n')).not.toContain(secret);
    const raw = overrides[name] ?? env.DATABASE_URL ?? '';
    if (raw.length >= 6) expect(problems.join('\n')).not.toContain(raw);
  });

  it.each(RULES)('does not touch a non-production start with the same bad value: %s', (_rule, overrides) => {
    for (const nodeEnv of ['test', 'development', undefined]) {
      expect(productionGateProblems({ ...goodEnv(), ...overrides, NODE_ENV: nodeEnv })).toEqual([]);
    }
  });

  it.each(RULES)('staging (ADMIN_DEPLOY_ENV=staging) is not gated: %s', (_rule, overrides) => {
    expect(productionGateProblems({ ...goodEnv(), ...overrides, ADMIN_DEPLOY_ENV: 'staging' })).toEqual([]);
  });

  it('only the exact word "staging" lifts the gate', () => {
    for (const v of ['Staging', 'true', '1', '', undefined]) {
      expect(productionGateProblems({ ...goodEnv(), ADMIN_DEPLOY_ENV: v, THROTTLE_MULTIPLIER: '50' }).length).toBeGreaterThan(0);
    }
  });

  it('reports every problem at once, not one per restart', () => {
    const env = {
      ...goodEnv(),
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/admin_panel_test',
      SIGNING_KEYS_DIR: 'D:/admin-panel/keys-test',
      THROTTLE_MULTIPLIER: '50',
      ADMIN_WEB_INSECURE_COOKIES: '1',
      BILLING_EUR_CASH: 'true',
      TRUST_PROXY: '1',
    };
    let message = '';
    try {
      assertProductionConfig(env);
    } catch (err) {
      message = (err as Error).message;
    }
    for (const name of ['DATABASE_URL', 'SIGNING_KEYS_DIR', 'THROTTLE_MULTIPLIER', 'ADMIN_WEB_INSECURE_COOKIES', 'BILLING_EUR_CASH', 'TRUST_PROXY']) {
      expect(message).toContain(name);
    }
    expect(message).not.toContain('postgres:postgres');
  });

  it('accepts a remote database host however the URL is spelled (positive controls for the host rules)', () => {
    const pw = randomBytes(24).toString('hex');
    const ok = [
      `postgres://admin_panel:${pw}@db.internal:5432/admin_panel`,
      `postgres://admin_panel:${pw}@db.example/admin_panel?host=db.internal`,
      `postgres://admin_panel:${pw}@db.example/admin_panel?host=db1.internal,db2.internal`,
      `postgres://admin_panel:${pw}@[2001:db8::5]/admin_panel`,
      `postgres://admin_panel:${pw}@10.0.0.7/admin_panel`,
      `postgres://admin_panel:${pw}@notlocalhost/admin_panel`,
    ];
    for (const DATABASE_URL of ok) expect(productionGateProblems({ ...goodEnv(), DATABASE_URL })).toEqual([]);
  });

  it('a URL without a host takes PGHOST: unset means localhost (refused), a remote name is accepted', () => {
    const pw = randomBytes(24).toString('hex');
    const bare = `postgres://admin_panel:${pw}@/admin_panel`;
    const unset = productionGateProblems({ ...goodEnv(), DATABASE_URL: bare, PGHOST: undefined });
    expect(unset.some((p) => p.startsWith('DATABASE_URL has no host'))).toBe(true);
    expect(productionGateProblems({ ...goodEnv(), DATABASE_URL: bare, PGHOST: '127.0.0.1' }).some((p) => p.startsWith('PGHOST'))).toBe(true);
    expect(productionGateProblems({ ...goodEnv(), DATABASE_URL: 'postgres:///admin_panel', PGHOST: 'db.internal', PGUSER: 'admin_panel', PGPASSWORD: pw })).toEqual([]);
    // PGHOST never overrides a host the URL does name.
    expect(productionGateProblems({ ...goodEnv(), PGHOST: '127.0.0.1' })).toEqual([]);
  });

  it('isLocalDbHost: loopback, unspecified and socket spellings are local, ordinary hosts are not', () => {
    for (const h of ['localhost', 'LOCALHOST.', 'a.localhost', '127.0.0.1', '127.255.0.9', '127.1', '0x7f.0.0.1', '2130706433', '0.0.0.0', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::', '::ffff:127.0.0.1', '/var/run/postgresql', '@abstract']) {
      expect(isLocalDbHost(h)).toBe(true);
    }
    for (const h of ['postgres', 'db.internal', '10.0.0.1', '128.0.0.1', '172.30.98.10', '2001:db8::1', '::2', 'localhost.example.com', 'notlocalhost']) {
      expect(isLocalDbHost(h)).toBe(false);
    }
  });

  it('judges what pg connects to, not what the text looks like: last parameter wins, ?database= and ?dbname= are ignored, PGHOST fills an empty host', () => {
    const pw = randomBytes(24).toString('hex');
    const ok = [
      { DATABASE_URL: `postgres://admin_panel:${pw}@db.example/admin_panel?host=127.0.0.1&host=db.internal` },
      { DATABASE_URL: `postgres://postgres:${pw}@db.example/admin_panel?user=postgres&user=admin_panel` },
      { DATABASE_URL: `postgres://admin_panel@db.example/admin_panel?password=short&password=${pw}` },
      { DATABASE_URL: `postgres://admin_panel:${pw}@db.example/admin_panel?database=x_test&dbname=y_test` },
      { DATABASE_URL: `postgres://admin_panel:${pw}@/admin_panel`, PGHOST: 'db.internal' },
      { DATABASE_URL: `postgresql://admin_panel:${pw}@db.example/admin_panel` },
    ];
    for (const o of ok) expect(productionGateProblems({ ...goodEnv(), ...o })).toEqual([]);
  });

  it('a refusal of an unreadable DATABASE_URL names the variable and the scheme rule, not only "not a valid URL"', () => {
    const p = productionGateProblems({ ...goodEnv(), DATABASE_URL: 'socket://u:p@db/var/run/postgresql?db=x' });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/^DATABASE_URL must start with postgres:\/\//);
  });

  // Literal list (not read from the gate): dropping any single name from LOCAL_NAMES turns exactly its row red.
  // Mutant: delete 'ip6-allhosts', 'ipv6-localhost', 'ipv6-loopback' or 'host.docker.internal' from LOCAL_NAMES and its row fails at isLocalDbHost.
  it.each(['localhost.localdomain', 'localhost4', 'localhost4.localdomain4', 'localhost6', 'localhost6.localdomain6', 'ip6-localhost', 'ip6-loopback', 'ip6-localnet', 'ip6-mcastprefix', 'ip6-allnodes', 'ip6-allrouters', 'broadcasthost', 'loopback', 'ip6-allhosts', 'ipv6-localhost', 'ipv6-loopback', 'host.docker.internal'])(
    'a /etc/hosts name for this machine is refused as a database host: %s',
    (name) => {
      expect(isLocalDbHost(name)).toBe(true);
      expect(isLocalDbHost(name.toUpperCase() + '.')).toBe(true);
      const url = `postgres://admin_panel:${'9f8e7d6c'.repeat(4)}@${name}/admin_panel`;
      const problems = productionGateProblems({ ...goodEnv(), DATABASE_URL: url });
      expect(problems.some((p) => p.startsWith('DATABASE_URL points at a local database host'))).toBe(true);
      // The fixed message text says "loopback", so test for the host in URL position, not the bare word.
      expect(problems.join('\n')).not.toContain(`@${name}`);
    },
  );

  it('a missing pg-connection-string is its own problem: it blames the installation, never the password, and names no value', () => {
    const pw = randomBytes(24).toString('hex');
    const env = { ...goodEnv(), DATABASE_URL: `postgres://admin_panel:${pw}@db.internal/admin_panel` };
    const problems = productionGateProblems(env, () => {
      throw new Error(`Cannot find module 'pg-connection-string' (${pw})`);
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^DATABASE_URL cannot be checked: the gate could not load pg-connection-string from the pg package/);
    expect(problems[0]).not.toMatch(/password|percent-encoded/i);
    expect(problems[0]).not.toContain(pw);
  });

  it('an unparseable DATABASE_URL keeps the percent-encoding advice and does not blame the installation', () => {
    const env = { ...goodEnv(), DATABASE_URL: 'postgres://admin_panel:topsecretvalue@db.internal/admin_panel' };
    const problems = productionGateProblems(env, () => () => {
      throw new Error('Invalid URL: topsecretvalue');
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^DATABASE_URL cannot be parsed the way node-postgres parses it .*percent-encoded/);
    expect(problems[0]).not.toMatch(/installation|could not load/);
    expect(problems[0]).not.toContain('topsecretvalue');
  });

  it('isExactProxyList accepts exact addresses and "off", refuses counts and networks', () => {
    for (const ok of [undefined, '', 'off', '172.30.98.10', '172.30.98.10, 172.30.98.11', '10.0.0.1/32', 'fd00::1/128']) expect(isExactProxyList(ok)).toBe(true);
    for (const bad of ['1', '10', '10.0.0.0/8', '172.30.98.0/24', '::/0', 'true', '*', '172.30.98.10,', 'a.b.c.d']) expect(isExactProxyList(bad)).toBe(false);
  });
});
