// Offline tests for the pure helpers of staging-rotation-drill.mjs. Run: node --test scripts/staging-rotation-drill.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey, verify } from 'node:crypto';
import {
  parseArgs, isTestName, pollUntil, keySetFacts, diffKeySets, checkRotation, checkKeyRevoke, checkChain,
  classifyLicenceResponse, signRequest, publicKeyB64u, buildReport, renderMarkdown, fmtMs, plan,
} from './staging-rotation-drill.mjs';

const ID = '6f0c1a3e-5b7d-4c64-9a52-1d7c7f1e0b11';
const env = (signer, issuedAt, keys) => ({ format: 'x', key_id: signer, payload: { type: 'keyset', issued_at: issuedAt, keys: keys.map(([k, until]) => ({ key_id: k, active_until: until })) }, signature: 's' });
const S0 = keySetFacts(env('A', '2026-01-01T00:00:00.000Z', [['A', null]]));
const S1 = keySetFacts(env('A', '2026-06-01T00:00:00.000Z', [['A', '2026-06-01T00:00:00.000Z'], ['B', null]]));
const S2 = keySetFacts(env('B', '2026-06-02T00:00:00.000Z', [['B', null]]));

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

test('pollUntil: done on 3rd poll with a fake clock', async () => {
  let now = 0;
  const r = await pollUntil({ check: async (n) => ({ done: n === 3, value: n }), intervalMs: 2000, timeoutMs: 60000, clock: () => now, sleep: async (ms) => { now += ms; } });
  assert.deepEqual([r.ok, r.polls, r.elapsedMs, r.value], [true, 3, 4000, 3]);
});

test('pollUntil: hard timeout and max polls', async () => {
  let now = 0;
  const clock = () => now;
  const sleep = async (ms) => { now += ms; };
  const t = await pollUntil({ check: async () => ({ done: false }), intervalMs: 1000, timeoutMs: 5000, clock, sleep });
  assert.equal(t.reason, 'timeout');
  assert.ok(t.elapsedMs <= 5000 && t.polls === 6);
  now = 0;
  const m = await pollUntil({ check: async () => ({ done: false }), intervalMs: 1, timeoutMs: 1e9, maxPolls: 4, clock, sleep });
  assert.deepEqual([m.reason, m.polls], ['max_polls', 4]);
  now = 0;
  const h = await pollUntil({ check: async () => ({ done: false }), intervalMs: 1, timeoutMs: 1e9, maxPolls: 1e9, clock, sleep });
  assert.equal(h.polls, 1000); // hard cap
});

test('keySetFacts rejects non key sets', () => {
  assert.throws(() => keySetFacts({}), /not a key set/);
  assert.equal(S1.activeId, 'B');
  assert.equal(S0.activeId, 'A');
});

test('diffKeySets', () => {
  assert.deepEqual(diffKeySets(S0, S1), { added: ['B'], removed: [], kept: ['A'] });
  assert.deepEqual(diffKeySets(S1, S2).removed, ['A']);
});

test('checkRotation passes for a real rotation and fails for tampered ones', () => {
  assert.ok(checkRotation(S0, S1, 'A').every((c) => c.ok));
  assert.ok(checkRotation(S0, S0, 'A').some((c) => !c.ok)); // nothing changed
  const unsigned = keySetFacts(env('B', '2026-06-01T00:00:00.000Z', [['A', '2026-06-01T00:00:00.000Z'], ['B', null]]));
  assert.ok(checkRotation(S0, unsigned, 'A').some((c) => c.name.includes('signed by the old key') && !c.ok));
  const dropped = keySetFacts(env('A', '2026-06-01T00:00:00.000Z', [['B', null]]));
  assert.ok(checkRotation(S0, dropped, 'A').some((c) => !c.ok)); // old key vanished: chain broken
  assert.ok(checkRotation(S0, S1, 'ZZZ').some((c) => !c.ok)); // licence signed by an unlisted key
});

test('checkKeyRevoke', () => {
  assert.ok(checkKeyRevoke(S2, 'A', 'B').every((c) => c.ok));
  assert.ok(checkKeyRevoke(S1, 'A', 'B').some((c) => !c.ok)); // A still published
});

test('checkChain', () => {
  assert.ok(checkChain(S0, [S1, S2], S2).every((c) => c.ok));
  assert.ok(checkChain(S0, [S2, S1], S1).some((c) => !c.ok)); // wrong order
  assert.ok(checkChain(S0, [S2], S2).some((c) => !c.ok)); // signer B not open-ended in S0
  assert.ok(checkChain(S0, [], S1).some((c) => !c.ok));
  assert.ok(checkChain(S0, [S1], S2).some((c) => !c.ok)); // does not end at latest
});

test('classifyLicenceResponse', () => {
  assert.deepEqual(classifyLicenceResponse(200, { key_id: 'B', payload: { revision: 4 } }), { kind: 'licence', keyId: 'B', revision: 4 });
  assert.equal(classifyLicenceResponse(403, { code: 'installation_revoked' }).kind, 'revoked');
  assert.equal(classifyLicenceResponse(403, { code: 'other' }).kind, 'other');
  assert.equal(classifyLicenceResponse(401, {}).kind, 'unauthenticated');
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

test('report and plan carry no secrets and render', () => {
  const steps = [{ id: 'B', title: 't', status: 'ok', metrics: { x: fmtMs(1500) }, checks: [{ name: 'c', ok: true, detail: '' }], notes: [] }];
  const r = buildReport({ startedAt: 'a', finishedAt: 'b', host: 'h', mode: 'execute' }, steps);
  assert.equal(r.ok, true);
  assert.match(renderMarkdown(r), /PASS/);
  assert.equal(buildReport({}, [{ ...steps[0], status: 'timeout' }]).ok, false);
  assert.equal(fmtMs(1500), '1.5 s');
  assert.equal(plan({ installation: ID, revokeOldKey: true, totpPrompt: false }).length, 6);
});
