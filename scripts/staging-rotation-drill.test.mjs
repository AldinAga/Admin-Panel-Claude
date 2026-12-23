// Offline tests for staging-rotation-drill.mjs: pure helpers, and the whole run through main() with a fake fetch,
// scripted prompts and a fake clock (no network, no stdin). Run: node --test scripts/staging-rotation-drill.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey, verify } from 'node:crypto';
import {
  main, parseArgs, isTestName, pollUntil, keySetFacts, diffKeySets, checkRotation, checkKeyRevoke, checkChain,
  classifyLicenceResponse, signRequest, publicKeyB64u, buildReport, overallResult, renderMarkdown, fmtMs, plan, chk, statusOfChecks,
} from './staging-rotation-drill.mjs';

const ID = '6f0c1a3e-5b7d-4c64-9a52-1d7c7f1e0b11';
const NAME = 'TEST-POS-ACTIVE';
const TOKEN = 'TOKEN-SECRET-VALUE';
const TOTP = '123456';
const envl = (signer, issuedAt, keys) => ({ format: 'x', key_id: signer, payload: { type: 'keyset', issued_at: issuedAt, keys: keys.map(([k, until]) => ({ key_id: k, active_until: until })) }, signature: 's' });
const E0 = envl('A', '2026-01-01T00:00:00.000Z', [['A', null]]);
const E1 = envl('A', '2026-06-01T00:00:00.000Z', [['A', '2026-06-01T00:00:00.000Z'], ['B', null]]);
const E2 = envl('B', '2026-06-02T00:00:00.000Z', [['B', null]]);
const S0 = keySetFacts(E0);
const S1 = keySetFacts(E1);
const S2 = keySetFacts(E2);
const failed = (checks) => checks.filter((c) => c.ok === false).map((c) => c.name);
const unverified = (checks) => checks.filter((c) => c.ok === null).map((c) => c.name);

// ---- pure helpers ---------------------------------------------------------------------------------------------

test('parseArgs: validation and defaults', () => {
  assert.equal(parseArgs(['--installation', ID]).execute, false);
  assert.equal(parseArgs(['--installation', ID, '--execute', '--totp-prompt']).totpPrompt, true);
  assert.throws(() => parseArgs([]), /--installation/);
  assert.throws(() => parseArgs(['--installation', 'nope']), /uuid/);
  assert.throws(() => parseArgs(['--installation', ID, '--token', 'x']), /unknown option/);
  assert.throws(() => parseArgs(['--installation', ID, '--poll-interval-ms', '10']), /1000/);
  assert.throws(() => parseArgs(['--installation', ID, '--poll-timeout-s', '99999']), /900/);
  assert.equal(parseArgs(['--help']).help, true);
});

test('isTestName', () => {
  assert.ok(isTestName('TEST-POS-ACTIVE'));
  assert.ok(!isTestName('Hotel Bristol POS'));
  assert.ok(!isTestName('test-pos'));
  assert.ok(!isTestName(undefined));
});

test('pollUntil: elapsed runs from t0, not from the start of the loop', async () => {
  let now = 10_000;
  const r = await pollUntil({ check: async (n) => ({ done: n === 3, value: n }), intervalMs: 2000, timeoutMs: 60000, clock: () => now, sleep: async (ms) => { now += ms; }, t0: 4_000 });
  assert.deepEqual([r.ok, r.polls, r.elapsedMs, r.value], [true, 3, 10_000, 3]); // 14000 - 4000, not 4000
  now = 10_000;
  const d = await pollUntil({ check: async (n) => ({ done: n === 3, value: n }), intervalMs: 2000, timeoutMs: 60000, clock: () => now, sleep: async (ms) => { now += ms; } });
  assert.equal(d.elapsedMs, 4000); // default t0 = loop start
});

test('pollUntil: hard timeout and max polls', async () => {
  let now = 0;
  const clock = () => now;
  const sleep = async (ms) => { now += ms; };
  const t = await pollUntil({ check: async () => ({ done: false }), intervalMs: 1000, timeoutMs: 5000, clock, sleep });
  assert.equal(t.reason, 'timeout');
  assert.deepEqual([t.polls, t.elapsedMs], [6, 5000]);
  now = 0;
  const m = await pollUntil({ check: async () => ({ done: false }), intervalMs: 1, timeoutMs: 1e9, maxPolls: 4, clock, sleep });
  assert.deepEqual([m.reason, m.polls], ['max_polls', 4]);
  now = 0;
  const h = await pollUntil({ check: async () => ({ done: false }), intervalMs: 1, timeoutMs: 1e9, maxPolls: 1e9, clock, sleep });
  assert.equal(h.polls, 1000); // hard cap
});

test('keySetFacts, diffKeySets', () => {
  assert.throws(() => keySetFacts({}), /not a key set/);
  assert.equal(S1.activeId, 'B');
  assert.equal(S0.activeId, 'A');
  assert.deepEqual(diffKeySets(S0, S1), { added: ['B'], removed: [], kept: ['A'] });
  assert.deepEqual(diffKeySets(S1, S2).removed, ['A']);
});

test('checkRotation: exact failing checks for each tampering', () => {
  assert.deepEqual([failed(checkRotation(S0, S1, 'A')), unverified(checkRotation(S0, S1, 'A'))], [[], []]);
  assert.deepEqual(failed(checkRotation(S0, S0, 'A')), ['new key set is newer (issued_at)', 'active key changed', 'new key id present', 'old key still published with an end date (chain)']); // nothing rotated
  const unsigned = keySetFacts(envl('B', '2026-06-01T00:00:00.000Z', [['A', '2026-06-01T00:00:00.000Z'], ['B', null]]));
  assert.deepEqual(failed(checkRotation(S0, unsigned, 'A')), ['set is signed by the old key (SPEC 5.1 rule 4)']);
  const dropped = keySetFacts(envl('A', '2026-06-01T00:00:00.000Z', [['B', null]]));
  assert.deepEqual(failed(checkRotation(S0, dropped, 'A')), ['old key still published with an end date (chain)', 'licence key still verifiable']);
  assert.deepEqual(failed(checkRotation(S0, S1, 'ZZZ')), ['licence key still verifiable']); // licence signed by an unlisted key
});

test('checkRotation: no licence key is UNVERIFIED, never a pass', () => {
  assert.deepEqual(unverified(checkRotation(S0, S1, null)), ['licence key still verifiable']);
  assert.deepEqual(failed(checkRotation(S0, S1, null)), []);
  assert.equal(statusOfChecks(checkRotation(S0, S1, null)), 'UNVERIFIED');
  assert.equal(statusOfChecks(checkRotation(S0, S1, 'A')), 'PASS');
});

test('checkKeyRevoke', () => {
  assert.deepEqual(failed(checkKeyRevoke(S2, 'A', 'B')), []);
  assert.deepEqual(failed(checkKeyRevoke(S1, 'A', 'B')), ['old key left the published set', 'set is signed by the current key']); // A still published, signed by A
});

test('checkChain: each rule fails on its own', () => {
  assert.deepEqual(failed(checkChain(S0, [S1, S2], S2)), []);
  assert.deepEqual(failed(checkChain(S0, [S2, S1], S1)), ['chain sets rise strictly in issued_at', 'every set is signed by a key open-ended in the set before it']);
  assert.deepEqual(failed(checkChain(S0, [S2], S2)), ['every set is signed by a key open-ended in the set before it']); // signer B not open-ended in S0
  assert.deepEqual(failed(checkChain(S0, [], S1)), ['chain is not empty']);
  assert.deepEqual(failed(checkChain(S0, [S1], S2)), ['chain ends at the latest set']);
});

test('classifyLicenceResponse', () => {
  assert.deepEqual(classifyLicenceResponse(200, { key_id: 'B', payload: { revision: 4 } }), { kind: 'licence', keyId: 'B', revision: 4 });
  assert.equal(classifyLicenceResponse(403, { code: 'installation_revoked' }).kind, 'revoked');
  assert.equal(classifyLicenceResponse(403, { code: 'other' }).kind, 'other');
  assert.equal(classifyLicenceResponse(401, {}).kind, 'unauthenticated');
  assert.equal(classifyLicenceResponse(503, {}).kind, 'other');
  assert.equal(classifyLicenceResponse(429, null).kind, 'rate_limited');
  assert.equal(classifyLicenceResponse(404, null).kind, 'no_licence');
});

test('signRequest produces a verifiable Ed25519 signature over the 5-line string', () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const sig = signRequest('get', '/v1/license', '2026-12-23T10:00:00.000Z', 'nonce1234567890123', Buffer.alloc(0), privateKey);
  const canonical = ['GET', '/v1/license', '2026-12-23T10:00:00.000Z', 'nonce1234567890123', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'].join('\n');
  assert.ok(verify(null, Buffer.from(canonical), createPublicKey(privateKey), Buffer.from(sig, 'base64url')));
  assert.equal(Buffer.from(publicKeyB64u(privateKey), 'base64url').length, 32);
});

test('overallResult: PASS only when every required step ran and passed', () => {
  const ok = (id) => ({ id, status: 'PASS' });
  const req = ['0', 'A', 'B', 'C', 'E'];
  const all = req.map(ok);
  assert.equal(overallResult(all, req, false), 'PASS');
  assert.equal(overallResult(all, req, true), 'ABORTED'); // an abort is never PASS, even when every step so far passed
  assert.equal(overallResult(all.slice(0, 3), req, false), 'FAIL'); // required steps never ran
  assert.equal(overallResult([...all.slice(0, 4), { id: 'E', status: 'UNVERIFIED' }], req, false), 'UNVERIFIED');
  assert.equal(overallResult([...all.slice(0, 2), { id: 'B', status: 'FAIL' }, ok('C'), ok('E')], req, false), 'FAIL');
  assert.equal(overallResult([...all.slice(0, 4), { id: 'E', status: 'running' }], req, false), 'FAIL');
  const r = buildReport({ required: req }, all);
  assert.deepEqual([r.result, r.ok], ['PASS', true]);
  assert.match(renderMarkdown({ ...r, startedAt: 'a', finishedAt: 'b', host: 'h', mode: 'm', steps: [{ id: 'B', title: 't', status: 'UNVERIFIED', metrics: { x: fmtMs(1500) }, checks: [chk('c', null)], notes: [] }] }), /\[\?\] UNVERIFIED c/);
  assert.equal(fmtMs(1500), '1.5 s');
  assert.equal(plan({ installation: ID, revokeOldKey: true, totpPrompt: false }).length, 7);
});

// ---- run() through main(): fake server, scripted prompts, fake clock -----------------------------------------

const KEY = generateKeyPairSync('ed25519').privateKey;
const PEM = KEY.export({ type: 'pkcs8', format: 'pem' });

function makeWorld(over = {}) {
  const w = {
    t: 1_800_000_000_000, latency: 100, callMs: 3000, visibleAfter: 5000, calls: [], effects: [],
    sets: [E0], licenceKey: 'A', licenceStatus: 200, revoked: false, dashboardStatus: 200, name: NAME, instStatus: 'active',
    rotateBad: false, licence503AfterRotation: false, ...over,
  };
  w.due = () => {
    for (const e of w.effects.filter((x) => x.at <= w.t)) e.fn();
    w.effects = w.effects.filter((x) => x.at > w.t);
  };
  const json = (status, body) => ({ status, body });
  const route = (method, u) => {
    const p = u.pathname;
    if (method === 'GET' && p === `/admin/v1/installations/${ID}`) return json(200, { name: w.name, status: w.revoked || w.adminRevoked ? 'revoked' : w.instStatus, publicKey: publicKeyB64u(KEY) });
    if (method === 'GET' && p === '/admin/v1/keys') return json(200, { keys: [{ status: 'active' }] });
    if (method === 'GET' && p === '/admin/v1/dashboard') return w.dashboardStatus === 200 ? json(200, w.dashboardBody ?? { outbox: { stuck: 0, pending: 0 } }) : json(w.dashboardStatus, { code: 'forbidden' });
    if (method === 'GET' && p === '/v1/keys') {
      const since = u.searchParams.get('since');
      return since ? json(200, { keySets: w.sets.filter((e) => e.payload.issued_at > since) }) : json(200, w.sets[w.sets.length - 1]);
    }
    if (method === 'GET' && p === '/v1/license') {
      if (w.revoked) return json(403, { code: 'installation_revoked' });
      return w.licenceStatus === 200 ? json(200, { key_id: w.licenceKey, payload: { revision: 1 } }) : json(w.licenceStatus, { code: 'x' });
    }
    const at = w.t; // arrival time of the write
    if (method === 'POST' && p === '/admin/v1/keys/rotate') {
      w.effects.push({ at: at + w.visibleAfter - 1000, fn: () => { w.sets.push(w.rotateBad ? { ...E1, key_id: 'Z' } : E1); if (w.licence503AfterRotation) w.licenceStatus = 503; } });
      return json(201, { newKeyId: 'B' });
    }
    if (method === 'POST' && p === '/admin/v1/keys/A/revoke') {
      w.effects.push({ at: at + w.visibleAfter, fn: () => { w.sets.push(E2); w.licenceKey = 'B'; w.licenceStatus = 200; } });
      return json(200, { keyId: 'A', status: 'retired', alreadyRetired: false });
    }
    if (method === 'POST' && p === `/admin/v1/installations/${ID}/revoke`) {
      w.adminRevoked = true; // the admin status flips with the write; the signed licence route follows visibleAfter later
      w.effects.push({ at: at + w.visibleAfter, fn: () => { w.revoked = true; } });
      return json(200, { id: ID, status: 'revoked' });
    }
    return json(404, { code: 'no_route' });
  };
  w.fetch = async (url, init) => {
    const u = new URL(url);
    w.calls.push({ method: init.method, path: u.pathname + u.search, init });
    w.due();
    const res = over.redirect ? { status: 302, body: null } : route(init.method, u);
    w.t += init.method === 'POST' ? w.callMs : w.latency;
    return new Response(res.body === null ? null : JSON.stringify(res.body), { status: res.status, headers: res.status === 302 ? { location: 'http://evil.example/' } : {} });
  };
  w.posts = () => w.calls.filter((c) => c.method === 'POST').map((c) => c.path);
  return w;
}

const answers = (o = {}) => async (p) => {
  if (p.includes('exact name')) return o.name ?? NAME;
  if (p.includes('FRESH')) return TOTP;
  if (p.includes('ACCEPT')) return o.accept ?? 'ACCEPT';
  if (p.includes('REPINNED')) return o.repin ?? 'REPINNED';
  return ''; // plain Enter
};

async function drill(w, { args = [], env = {}, ask = answers(), noKey = false } = {}) {
  const files = {};
  const out = [];
  const code = await main(
    ['--installation', ID, '--execute', '--totp-prompt', '--poll-interval-ms', '1000', ...args],
    { STAGING_API_URL: 'http://192.168.1.199:4100', STAGING_OPERATOR_TOKEN: TOKEN, ...(noKey ? {} : { DRILL_INSTALLATION_KEY_FILE: 'k.pem' }), ...env },
    { fetch: w.fetch, clock: () => w.t, sleep: async (ms) => { w.t += ms; }, ask, readFile: () => PEM, write: (n, t) => { files[n] = t; }, log: (m) => out.push(m), err: (m) => out.push(m) },
  );
  const json = Object.entries(files).find(([n]) => n.endsWith('.json'));
  return { code, files, out, report: json ? JSON.parse(json[1]) : null };
}
const stepOf = (r, id) => r.report.steps.find((s) => s.id === id);

test('run: happy path is PASS, exit 0, and the report has no secrets', async () => {
  const w = makeWorld();
  const r = await drill(w, { args: ['--revoke-old-key'] });
  assert.equal(r.code, 0);
  assert.equal(r.report.result, 'PASS');
  assert.deepEqual(r.report.steps.map((s) => [s.id, s.status]), [['0', 'PASS'], ['A', 'PASS'], ['B', 'PASS'], ['B2', 'PASS'], ['C', 'PASS'], ['E', 'PASS']]);
  assert.deepEqual(w.posts(), ['/admin/v1/keys/rotate', '/admin/v1/keys/A/revoke', `/admin/v1/installations/${ID}/revoke`]);
  assert.equal(Object.keys(r.files).length, 2);
  const everything = JSON.stringify(r.files) + r.out.join('\n');
  assert.ok(!everything.includes(TOKEN) && !everything.includes(TOTP) && !everything.includes('PRIVATE KEY'));
  assert.ok(w.calls.every((c) => c.init.redirect === 'manual'));
});

test('measurement: seconds run from T0 (taken before the call) to the observation, one subtraction', async () => {
  const w = makeWorld(); // every POST takes 3000 ms; rotation visible 4000 ms after it started, revoke 5000 ms
  const r = await drill(w);
  // revoke: polls arrive at +3000 (200), +4100 (200), +5200 (403, answer back at +5300)
  assert.equal(stepOf(r, 'C').timings.fromT0Ms, 5300);
  assert.equal(stepOf(r, 'C').timings.callMs, 3000);
  assert.equal(stepOf(r, 'C').timings.afterCallMs, 2300);
  assert.match(stepOf(r, 'C').metrics['seconds from T0 to first 403 installation_revoked'], /^5\.3 s$/);
  assert.match(stepOf(r, 'C').metrics['seconds from the end of the revoke call'], /^2\.3 s$/);
  // rotation: visible at +4000: poll at +3000 misses, poll at +4100 sees it, answer back at +4200
  assert.equal(stepOf(r, 'B').timings.fromT0Ms, 4200);
});

test('ABORTED: a wrong installation name is ABORTED (exit 3), never PASS, and nothing is written to the server', async () => {
  const w = makeWorld();
  const r = await drill(w, { ask: answers({ name: 'something else' }) });
  assert.equal(r.code, 3);
  assert.equal(r.report.result, 'ABORTED');
  assert.equal(r.report.ok, false);
  assert.deepEqual(w.posts(), []);
  assert.match(r.files[Object.keys(r.files).find((n) => n.endsWith('.md'))], /Result: ABORTED/);
});

test('UNVERIFIED: no key file means no licence check passes, and the owner must ACCEPT before anything irreversible', async () => {
  const w = makeWorld();
  const r = await drill(w, { noKey: true });
  assert.equal(r.code, 4);
  assert.equal(r.report.result, 'UNVERIFIED');
  assert.deepEqual(unverified(stepOf(r, 'B').checks), ['licence key still verifiable']);
  assert.deepEqual(unverified(stepOf(r, 'C').checks), ['consumer sees 403 installation_revoked']);
  const w2 = makeWorld();
  const r2 = await drill(w2, { noKey: true, ask: answers({ accept: 'no' }) });
  assert.equal(r2.code, 3);
  assert.deepEqual(w2.posts(), []); // declined: not even the rotation was done
});

test('UNVERIFIED: a 503 on the licence after rotation does not pass "licence key still verifiable"', async () => {
  const w = makeWorld({ licence503AfterRotation: true });
  const r = await drill(w);
  assert.deepEqual(unverified(stepOf(r, 'B').checks), ['licence key still verifiable']);
  assert.equal(stepOf(r, 'B').status, 'UNVERIFIED');
  assert.equal(r.report.result, 'UNVERIFIED');
  assert.equal(r.code, 4);
});

test('UNVERIFIED: a 403 on the dashboard does not skip the outbox check with a PASS', async () => {
  const w = makeWorld({ dashboardStatus: 403 });
  const r = await drill(w);
  assert.deepEqual(unverified(stepOf(r, '0').checks), ['outbox is empty (stuck = 0)']);
  assert.deepEqual(unverified(stepOf(r, 'E').checks), ['outbox is empty (stuck = 0)']);
  assert.equal(r.report.result, 'UNVERIFIED');
  assert.equal(r.code, 4);
});

test('UNVERIFIED: a dashboard answer without outbox.stuck is not read as "empty"; stuck > 0 fails', async () => {
  const r = await drill(makeWorld({ dashboardBody: {} }));
  assert.deepEqual(unverified(stepOf(r, '0').checks), ['outbox is empty (stuck = 0)']);
  assert.equal(r.report.result, 'UNVERIFIED');
  const w = makeWorld({ dashboardBody: { outbox: { stuck: 2, pending: 2 } } });
  const r2 = await drill(w);
  assert.deepEqual(failed(stepOf(r2, '0').checks), ['outbox is empty (stuck = 0)']);
  assert.deepEqual(w.posts(), []); // preflight failed: nothing written
});

test('FAIL in B stops the drill before the irreversible installation revoke', async () => {
  const w = makeWorld({ rotateBad: true });
  const r = await drill(w);
  assert.equal(stepOf(r, 'B').status, 'FAIL');
  assert.equal(r.report.result, 'FAIL');
  assert.equal(r.code, 1);
  assert.deepEqual(w.posts(), ['/admin/v1/keys/rotate']);
  assert.equal(w.revoked, false);
});

test('B2 needs the REPINNED confirmation before the old key is revoked', async () => {
  const w = makeWorld();
  const r = await drill(w, { args: ['--revoke-old-key'], ask: answers({ repin: 'yes' }) });
  assert.equal(r.code, 3);
  assert.equal(r.report.result, 'ABORTED');
  assert.deepEqual(w.posts(), ['/admin/v1/keys/rotate']);
});

test('a poll that never sees the change times out as FAIL (hard timeout), without revoking the installation', async () => {
  const w = makeWorld({ visibleAfter: 10_000_000 });
  const r = await drill(w, { args: ['--poll-timeout-s', '5'] });
  assert.equal(stepOf(r, 'B').status, 'FAIL');
  assert.equal(r.code, 1);
  assert.deepEqual(w.posts(), ['/admin/v1/keys/rotate']);
});

test('main: a name without TEST is refused before any write', async () => {
  const w = makeWorld({ name: 'Hotel Bristol POS' });
  const r = await drill(w, { ask: answers({ name: 'Hotel Bristol POS' }) });
  assert.equal(r.code, 1);
  assert.equal(r.report.result, 'FAIL');
  assert.deepEqual(failed(stepOf(r, '0').checks), ['installation name starts with TEST']);
  assert.deepEqual(w.posts(), []);
});

test('main: a redirect is not followed and the run fails', async () => {
  const w = makeWorld({ redirect: true });
  const r = await drill(w);
  assert.equal(r.code, 1);
  assert.equal(w.calls.length, 1); // nothing was requested after the 302
  assert.equal(w.calls[0].init.redirect, 'manual');
  assert.equal(r.report.result, 'FAIL');
  assert.match(r.out.join('\n'), /redirect 302, refusing to follow/);
});

test('main: refused host, missing URL, missing token and bad input exit 2 without any request', async () => {
  const calls = [];
  const io = { fetch: async (...a) => { calls.push(a); throw new Error('must not be called'); }, ask: async () => '', write: () => assert.fail('no report expected'), log: () => {}, err: () => {} };
  const base = ['--installation', ID];
  assert.equal(await main([...base, '--execute'], { STAGING_API_URL: 'https://admin.ald1n.com', STAGING_OPERATOR_TOKEN: TOKEN }, io), 2);
  assert.equal(await main([...base, '--execute'], { STAGING_API_URL: 'http://10.0.0.5:4100', STAGING_OPERATOR_TOKEN: TOKEN }, io), 2);
  assert.equal(await main([...base, '--execute'], { STAGING_OPERATOR_TOKEN: TOKEN }, io), 2);
  assert.equal(await main([...base, '--execute'], { STAGING_API_URL: 'http://192.168.1.199:4100' }, io), 2); // no token
  assert.equal(await main([...base, '--execute'], { STAGING_API_URL: 'http://192.168.1.199:4100', STAGING_OPERATOR_TOKEN: 'a b' }, io), 2);
  assert.equal(await main([...base, '--execute'], { STAGING_API_URL: 'http://192.168.1.199:4100', STAGING_OPERATOR_TOKEN: TOKEN, DRILL_INSTALLATION_KEY_FILE: 'k.pem' }, { ...io, readFile: () => Buffer.from('not a key') }), 2);
  assert.equal(await main(['--execute'], { STAGING_API_URL: 'http://192.168.1.199:4100' }, io), 2); // no --installation
  assert.equal(await main([...base, '--execute', '--token', TOKEN], { STAGING_API_URL: 'http://192.168.1.199:4100' }, io), 2);
  assert.deepEqual(calls, []);
});

test('main: dry-run (the default) sends nothing, writes nothing, needs no token', async () => {
  const out = [];
  const io = { fetch: async () => assert.fail('dry-run must not use the network'), ask: async () => assert.fail('dry-run must not prompt'), write: () => assert.fail('dry-run must not write'), log: (m) => out.push(m), err: (m) => out.push(m) };
  assert.equal(await main(['--installation', ID, '--revoke-old-key'], { STAGING_API_URL: 'http://192.168.1.199:4100' }, io), 0);
  const text = out.join('\n');
  assert.match(text, /DRY RUN/);
  assert.match(text, /POST \/admin\/v1\/keys\/rotate/);
  assert.match(text, /TERMINAL/);
});
