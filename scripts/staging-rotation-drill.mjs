#!/usr/bin/env node
// Rehearsal of signing-key ROTATION, old-key REVOKE and installation REVOKE on STAGING, with timing measured from
// the write call to the moment a consumer (this script, signing like an installation) sees the new state.
// DRY-RUN by default: no network, no prompts. Writes happen only with --execute. Runbook: docs/runbooks/rotation-revoke-drill.md.
// Plain Node 20 (global fetch, node:crypto), no dependencies, nothing to install.
//
//   node scripts/staging-rotation-drill.mjs --installation <uuid> [--revoke-old-key] [--totp-prompt] [--execute]
//   node scripts/staging-rotation-drill.mjs --help
//
// Env (never in args, never printed, never in the report):
//   STAGING_API_URL            admin-api origin, e.g. http://192.168.1.199:4100 (same host guard as staging-seed-licenses.mjs)
//   STAGING_ALLOWED_HOST       optional, one exact extra host name
//   STAGING_OPERATOR_TOKEN     bearer token of the OWNER's operator session (the owner logs in and supplies it)
//   DRILL_INSTALLATION_KEY_FILE  path to the TEST installation's Ed25519 private key (PKCS8 PEM), so the script can
//                              sign GET /v1/license like the installation does. Without it steps A/B/C skip the licence polls.
import process from 'node:process';
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { checkTarget } from './staging-seed-licenses.mjs';

export const EXIT = { OK: 0, FAILED: 1, USAGE: 2, ABORTED: 3 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const HARD_MAX_POLLS = 1000;

// ---- pure helpers (unit-tested in staging-rotation-drill.test.mjs) ------------------------------------------

export const HELP = `Rotation / revoke drill on STAGING (dry-run unless --execute).

Usage:
  node scripts/staging-rotation-drill.mjs --installation <uuid> [options]

Options:
  --installation <uuid>   TEST installation to revoke in step C. Its name must start with "TEST" (checked via the API).
  --revoke-old-key        Step B2: also revoke the retired old signing key and time the re-issued licence.
  --totp-prompt           The script asks for each TOTP code and calls the write route itself (exact T0).
                          Without it the script stops and the owner performs each write in the admin UI/curl, then presses Enter.
  --execute               Perform the writes. Without it nothing is sent anywhere.
  --poll-interval-ms <n>  Pause between polls, 1000..30000 (default 2000).
  --poll-timeout-s <n>    Hard timeout per poll loop, 5..900 (default 120).
  --help                  This text.

Env: STAGING_API_URL, STAGING_OPERATOR_TOKEN, DRILL_INSTALLATION_KEY_FILE (optional), STAGING_ALLOWED_HOST (optional).
Exit codes: 0 all checks passed | 1 a check failed or a poll timed out | 2 bad input or refused target | 3 aborted by the owner.
Report: ./drill-report-<timestamp>.json and .md (no secrets).`;

export function parseArgs(argv) {
  const o = { installation: null, revokeOldKey: false, totpPrompt: false, execute: false, help: false, intervalMs: 2000, timeoutS: 120 };
  const num = (name, v, lo, hi) => {
    const n = Number(v);
    if (!/^\d+$/.test(String(v ?? '')) || n < lo || n > hi) throw new Error(`${name} must be an integer ${lo}..${hi}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--execute') o.execute = true;
    else if (a === '--revoke-old-key') o.revokeOldKey = true;
    else if (a === '--totp-prompt') o.totpPrompt = true;
    else if (a === '--installation') o.installation = argv[++i] ?? '';
    else if (a === '--poll-interval-ms') o.intervalMs = num(a, argv[++i], 1000, 30000);
    else if (a === '--poll-timeout-s') o.timeoutS = num(a, argv[++i], 5, 900);
    else throw new Error(`unknown option "${a}" (see --help; secrets are never passed as arguments)`);
  }
  if (!o.help && !UUID.test(o.installation ?? '')) throw new Error('--installation <uuid> is required (the id of the TEST installation)');
  return o;
}

// Only an installation named TEST... is ever revoked. A name is a weak marker, so the owner confirms it too.
export const isTestName = (name) => typeof name === 'string' && /^TEST([-_ ]|$)/.test(name);

export const fmtMs = (ms) => (ms === null || ms === undefined ? 'n/a' : `${(ms / 1000).toFixed(1)} s`);

// Polls `check()` until it returns { done: true, value }. Bounded by BOTH a deadline and a poll count.
// `clock()` returns ms, `sleep(ms)` waits; both injectable so tests run on a fake clock.
export async function pollUntil({ check, intervalMs, timeoutMs, maxPolls = HARD_MAX_POLLS, clock = Date.now, sleep }) {
  const cap = Math.min(maxPolls, HARD_MAX_POLLS);
  const started = clock();
  let polls = 0;
  let last;
  while (true) {
    polls++;
    last = await check(polls);
    const elapsedMs = clock() - started;
    if (last?.done) return { ok: true, reason: 'done', polls, elapsedMs, value: last.value };
    if (polls >= cap) return { ok: false, reason: 'max_polls', polls, elapsedMs, value: last?.value };
    if (elapsedMs + intervalMs > timeoutMs) return { ok: false, reason: 'timeout', polls, elapsedMs, value: last?.value };
    await sleep(intervalMs);
  }
}

// A signed key set envelope: { format, key_id (the SIGNER), payload: { type, issued_at, keys[] }, signature }.
export function keySetFacts(env) {
  const p = env?.payload;
  if (!p || typeof p.issued_at !== 'string' || !Array.isArray(p.keys)) throw new Error('response is not a key set envelope (no payload.issued_at / payload.keys)');
  const keys = p.keys.map((k) => ({ id: k.key_id, until: k.active_until ?? null }));
  const open = keys.filter((k) => k.until === null);
  return { issuedAt: p.issued_at, signer: env.key_id ?? null, keys, ids: keys.map((k) => k.id), openCount: open.length, activeId: open.length === 1 ? open[0].id : null };
}

const chk = (name, ok, detail = '') => ({ name, ok: Boolean(ok), detail });

export function diffKeySets(before, after) {
  return {
    added: after.ids.filter((id) => !before.ids.includes(id)),
    removed: before.ids.filter((id) => !after.ids.includes(id)),
    kept: after.ids.filter((id) => before.ids.includes(id)),
  };
}

// After rotation: new active key, old key still published (so licences it signed still verify) but closed, set signed by the OLD key.
export function checkRotation(before, after, licenceKeyId) {
  const d = diffKeySets(before, after);
  const old = after.keys.find((k) => k.id === before.activeId);
  return [
    chk('new key set is newer (issued_at)', Date.parse(after.issuedAt) > Date.parse(before.issuedAt), `${before.issuedAt} -> ${after.issuedAt}`),
    chk('exactly one open-ended key', after.openCount === 1, `open keys: ${after.openCount}`),
    chk('active key changed', after.activeId !== null && after.activeId !== before.activeId, `${before.activeId} -> ${after.activeId}`),
    chk('new key id present', d.added.includes(after.activeId), `added: ${d.added.join(', ') || 'none'}`),
    chk('old key still published with an end date (chain)', Boolean(old && old.until), old ? `active_until ${old.until}` : 'old key missing'),
    chk('set is signed by the old key (SPEC 5.1 rule 4)', after.signer === before.activeId, `signer ${after.signer}`),
    chk('licence key still verifiable', licenceKeyId == null || after.ids.includes(licenceKeyId), licenceKeyId ? `licence key ${licenceKeyId}` : 'licence key unknown (no key file)'),
  ];
}

export function checkKeyRevoke(after, oldKeyId, newKeyId) {
  return [
    chk('old key left the published set', !after.ids.includes(oldKeyId), `keys: ${after.ids.join(', ')}`),
    chk('new key is the only open-ended key', after.activeId === newKeyId, `active ${after.activeId}`),
    chk('set is signed by the current key', after.signer === newKeyId, `signer ${after.signer}`),
  ];
}

// The chain a consumer walks with ?since=: oldest first, strictly rising, every signer open-ended in the set before it.
export function checkChain(baseline, sets, latest) {
  if (sets.length === 0) return [chk('chain is not empty', false, 'GET /v1/keys?since= returned no sets')];
  let prev = baseline;
  let ordered = true;
  let signedOk = true;
  for (const s of sets) {
    if (!(Date.parse(s.issuedAt) > Date.parse(prev.issuedAt))) ordered = false;
    if (!prev.keys.some((k) => k.id === s.signer && k.until === null)) signedOk = false;
    prev = s;
  }
  return [
    chk('chain sets rise strictly in issued_at', ordered),
    chk('every set is signed by a key open-ended in the set before it', signedOk),
    chk('chain ends at the latest set', prev.issuedAt === latest.issuedAt, `${prev.issuedAt} vs ${latest.issuedAt}`),
  ];
}

// What a signed GET /v1/license answer means for the consumer.
export function classifyLicenceResponse(status, body) {
  if (status === 200) {
    const keyId = typeof body?.key_id === 'string' ? body.key_id : null;
    return { kind: 'licence', keyId, revision: Number.isInteger(body?.payload?.revision) ? body.payload.revision : null };
  }
  if (status === 403 && body?.code === 'installation_revoked') return { kind: 'revoked' };
  if (status === 401) return { kind: 'unauthenticated' };
  if (status === 429) return { kind: 'rate_limited' };
  if (status === 404) return { kind: 'no_licence' };
  return { kind: 'other', status };
}

export function signRequest(method, pathWithQuery, timestamp, nonce, body, privateKey) {
  const bodyHash = body.length === 0 ? EMPTY_BODY_SHA256 : createHash('sha256').update(body).digest('hex');
  const canonical = [method.toUpperCase(), pathWithQuery, timestamp, nonce, bodyHash].join('\n');
  return sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64url');
}

export const publicKeyB64u = (privateKey) => createPublicKey(privateKey).export({ format: 'jwk' }).x;

export function buildReport(meta, steps) {
  const checks = steps.flatMap((s) => s.checks ?? []);
  const timedOut = steps.some((s) => s.status === 'timeout');
  return { ...meta, ok: !timedOut && checks.every((c) => c.ok) && steps.every((s) => s.status !== 'failed'), steps };
}

export function renderMarkdown(r) {
  const out = [`# Rotation / revoke drill on staging`, '', `Run: ${r.startedAt} -> ${r.finishedAt ?? 'unfinished'}  `, `Host: ${r.host}  `, `Mode: ${r.mode}  `, `Result: ${r.ok ? 'PASS' : 'FAIL'}`, ''];
  for (const s of r.steps) {
    out.push(`## ${s.id}. ${s.title} (${s.status})`, '');
    for (const [k, v] of Object.entries(s.metrics ?? {})) out.push(`- ${k}: ${v}`);
    for (const c of s.checks ?? []) out.push(`- [${c.ok ? 'x' : ' '}] ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
    for (const n of s.notes ?? []) out.push(`- note: ${n}`);
    out.push('');
  }
  return out.join('\n');
}

// ---- runtime ------------------------------------------------------------------------------------------------

class Fail extends Error {}
const die = (m) => {
  throw new Fail(m);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toISOString();
const log = (m) => console.log(`[${ts()}] ${m}`);

let base = '';
let token = '';
let privateKey = null;
let installationId = '';
let driftMs = 0;

async function http(method, path, { auth = true, headers = {}, body, expect = [200] } = {}) {
  let res;
  try {
    res = await fetch(base + path, {
      method,
      redirect: 'manual', // a redirect must never carry the token to another host
      signal: AbortSignal.timeout(20_000),
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(auth ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`${method} ${path.split('?')[0]} failed (${err?.name ?? 'error'}): no response`); // not err.message: it can echo headers
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`${method} ${path.split('?')[0]} -> redirect ${res.status}, refusing to follow`);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body stays null */
  }
  const serverDate = Date.parse(res.headers.get('date') ?? '');
  if (!Number.isNaN(serverDate)) driftMs = Date.now() - serverDate;
  if (!expect.includes(res.status)) throw new Error(`${method} ${path.split('?')[0]} -> ${res.status} ${(json?.code ?? '') + ' ' + (json?.message ?? '')}`.trim());
  return { status: res.status, json };
}

// Public key set. A throwaway query value and no-cache keep a proxy's 5-minute cache out of the timing.
const getKeySet = async () => keySetFacts((await http('GET', `/v1/keys?_drill=${randomBytes(4).toString('hex')}`, { auth: false, headers: { 'cache-control': 'no-cache' } })).json);

async function getChain(sinceIso) {
  const res = await http('GET', `/v1/keys?since=${encodeURIComponent(sinceIso)}`, { auth: false, headers: { 'cache-control': 'no-cache' } });
  if (!Array.isArray(res.json?.keySets)) die('GET /v1/keys?since= did not return { keySets }');
  return res.json.keySets.map(keySetFacts);
}

// Signed GET /v1/license, exactly like the installation: five-line canonical string, fresh nonce each call.
async function getLicence() {
  const timestamp = new Date().toISOString();
  const nonce = randomBytes(16).toString('base64url');
  const signature = signRequest('GET', '/v1/license', timestamp, nonce, Buffer.alloc(0), privateKey);
  const res = await http('GET', '/v1/license', {
    auth: false,
    expect: [200, 401, 403, 404, 429, 500, 502, 503],
    headers: { 'x-installation-id': installationId, 'x-timestamp': timestamp, 'x-nonce': nonce, 'x-signature': signature },
  });
  return classifyLicenceResponse(res.status, res.json);
}

async function ask(rl, prompt) {
  return (await rl.question(`[${ts()}] ${prompt}`)).trim();
}

// One write: either the script calls the route with a TOTP the owner types (exact T0), or the owner does it elsewhere.
async function writeStep(rl, opts, { label, method, path, body, ownerHow }) {
  if (opts.totpPrompt) {
    const code = await ask(rl, `${label}: type a FRESH 6-digit TOTP code (not the one used before) and press Enter, empty line aborts: `);
    if (!/^\d{6}$/.test(code)) die('aborted: no valid 6-digit code entered');
    const t0 = Date.now();
    log(`T0 ${label}: ${method} ${path}`);
    const res = await http(method, path, { headers: { 'x-totp': code }, body, expect: [200, 201] });
    return { t0, t0Iso: new Date(t0).toISOString(), returnedMs: Date.now() - t0, response: res.json, how: 'script' };
  }
  log(`STOP. Owner action needed: ${ownerHow}`);
  const a = await ask(rl, `${label}: press Enter right after you click/send it (type "abort" to stop the drill): `);
  if (a.toLowerCase() === 'abort') die('aborted by the owner');
  const t0 = Date.now(); // upper bound: the moment of Enter, a little after the real click
  return { t0, t0Iso: new Date(t0).toISOString(), returnedMs: null, response: null, how: 'owner' };
}

const step = (id, title) => ({ id, title, status: 'running', startedAt: ts(), metrics: {}, checks: [], notes: [] });
const finish = (s) => {
  s.endedAt = ts();
  if (s.status === 'running') s.status = s.checks.every((c) => c.ok) ? 'ok' : 'failed';
  for (const c of s.checks) log(`  ${c.ok ? 'PASS' : 'FAIL'} ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
  return s;
};

export function plan(opts) {
  const w = opts.totpPrompt ? 'script calls the route with the TOTP you type' : 'you do it in the admin UI or with curl, the script waits for Enter';
  return [
    'Preflight: host guard; GET /admin/v1/installations/<id> (name must start with TEST, status active, public key matches the key file); GET /admin/v1/keys (exactly one active key); GET /admin/v1/dashboard (outbox.stuck = 0); clock drift via Date header.',
    'A. Baseline: GET /v1/keys (key set revision, key ids); signed GET /v1/license as the test installation (key_id, revision).',
    `B. Rotation (${w}): POST /admin/v1/keys/rotate (fresh TOTP). Poll GET /v1/keys until a new active key appears; check chain via GET /v1/keys?since=<baseline issued_at>; old key still published; licence still verifiable.`,
    opts.revokeOldKey
      ? `B2. Old-key revoke (${w}): POST /admin/v1/keys/<KEY_A>/revoke (a different fresh TOTP). Poll GET /v1/keys until KEY_A is gone, then signed GET /v1/license until key_id is the new key (worker re-issue via outbox).`
      : 'B2. Old-key revoke: SKIPPED (add --revoke-old-key).',
    `C. Installation revoke (${w}): POST /admin/v1/installations/${opts.installation}/revoke {reason} (fresh TOTP). Poll signed GET /v1/license until 403 installation_revoked; confirm status revoked via GET /admin/v1/installations/<id>. TERMINAL for that installation.`,
    'D. Write ./drill-report-<timestamp>.json and .md (no token, no TOTP, no key material).',
  ];
}

async function run(opts) {
  const startedAt = ts();
  const host = new URL(base).host;
  const steps = [];
  const meta = { startedAt, host, mode: 'execute', installationId: opts.installation };
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const pollOpts = (check) => ({ check, intervalMs: opts.intervalMs, timeoutMs: opts.timeoutS * 1000, sleep });
  let code = EXIT.OK;
  try {
    // ---- preflight
    const pre = step('0', 'Preflight');
    steps.push(pre);
    const inst = (await http('GET', `/admin/v1/installations/${installationId}`)).json;
    pre.checks.push(chk('installation name starts with TEST', isTestName(inst?.name), `name "${inst?.name}"`));
    pre.checks.push(chk('installation is active', inst?.status === 'active', `status ${inst?.status}`));
    if (privateKey) pre.checks.push(chk('key file matches the installation public key', inst?.publicKey === publicKeyB64u(privateKey)));
    else pre.notes.push('no DRILL_INSTALLATION_KEY_FILE: licence polls are skipped, only key set timing is measured');
    const keys = (await http('GET', '/admin/v1/keys')).json;
    pre.checks.push(chk('exactly one active signing key', keys?.keys?.filter((k) => k.status === 'active').length === 1));
    try {
      const dash = (await http('GET', '/admin/v1/dashboard')).json;
      pre.checks.push(chk('outbox is empty (stuck = 0)', dash?.outbox?.stuck === 0, `stuck ${dash?.outbox?.stuck}`));
    } catch (e) {
      pre.notes.push(`dashboard not read: ${e.message}`);
    }
    pre.checks.push(chk('clock drift under 60 s', Math.abs(driftMs) < 60_000, `${(driftMs / 1000).toFixed(1)} s (signed requests allow 300 s)`));
    finish(pre);
    if (pre.status === 'failed') die('preflight failed, nothing was changed');
    const answer = await ask(rl, `Installation "${inst.name}" (${installationId}) will be REVOKED in step C and cannot be restored. Type its exact name to continue: `);
    if (answer !== inst.name) die('aborted: name not confirmed');

    // ---- A baseline
    const A = step('A', 'Baseline');
    steps.push(A);
    const before = await getKeySet();
    const keyA = before.activeId;
    A.metrics = { 'key set issued_at': before.issuedAt, 'key ids': before.ids.join(', '), 'active key (KEY_A)': keyA, signer: before.signer };
    A.checks.push(chk('baseline has one active key', Boolean(keyA)));
    let lic0 = null;
    if (privateKey) {
      lic0 = await getLicence();
      A.metrics['licence key_id'] = lic0.keyId ?? lic0.kind;
      A.metrics['licence revision'] = lic0.revision ?? 'n/a';
      A.checks.push(chk('test installation gets a licence', lic0.kind === 'licence', lic0.kind));
    }
    finish(A);
    if (A.status === 'failed') die('baseline failed, nothing was changed');

    // ---- B rotation
    const B = step('B', 'Signing key rotation');
    steps.push(B);
    const w1 = await writeStep(rl, opts, { label: 'Rotation', method: 'POST', path: '/admin/v1/keys/rotate', ownerHow: 'Admin web, Kljucevi, "Rotiraj kljuc", Nastavi, fresh TOTP. Or POST /admin/v1/keys/rotate with X-TOTP.' });
    B.metrics = { T0: w1.t0Iso, 'T0 meaning': w1.how === 'script' ? 'start of the API call' : 'moment of Enter (upper bound)', 'call duration': fmtMs(w1.returnedMs) };
    let after = null;
    const pb = await pollUntil(pollOpts(async () => {
      const k = await getKeySet();
      return { done: k.activeId !== null && k.activeId !== keyA, value: k };
    }));
    B.metrics['polls'] = pb.polls;
    if (!pb.ok) {
      B.status = 'timeout';
      B.notes.push(`new key not seen after ${pb.polls} polls (${pb.reason})`);
      finish(B);
      code = EXIT.FAILED;
      throw new Fail('rotation not observed; see report');
    }
    after = pb.value;
    B.metrics['seconds from T0 to new key set seen'] = fmtMs(pb.elapsedMs);
    B.metrics['new active key (KEY_B)'] = after.activeId;
    B.metrics['key ids after'] = after.ids.join(', ');
    const lic1 = privateKey ? await getLicence() : null;
    if (lic1) B.metrics['licence key_id right after rotation'] = lic1.keyId ?? lic1.kind;
    B.checks.push(...checkRotation(before, after, lic1?.keyId ?? lic0?.keyId));
    B.checks.push(...checkChain(before, await getChain(before.issuedAt), after));
    finish(B);
    const keyB = after.activeId;

    // ---- B2 old key revoke
    let afterRevoke = after;
    if (opts.revokeOldKey) {
      const B2 = step('B2', 'Old signing key revoke');
      steps.push(B2);
      await ask(rl, 'Wait for the NEXT TOTP code (30 s window), then press Enter: ');
      const w2 = await writeStep(rl, opts, { label: 'Key revoke', method: 'POST', path: `/admin/v1/keys/${keyA}/revoke`, ownerHow: `POST /admin/v1/keys/${keyA}/revoke with X-TOTP (there is no button in the web app).` });
      B2.metrics = { T0: w2.t0Iso, 'T0 meaning': w2.how === 'script' ? 'start of the API call' : 'moment of Enter (upper bound)', 'revoked key (KEY_A)': keyA };
      const pk = await pollUntil(pollOpts(async () => {
        const k = await getKeySet();
        return { done: !k.ids.includes(keyA), value: k };
      }));
      if (!pk.ok) {
        B2.status = 'timeout';
        B2.notes.push(`KEY_A still published after ${pk.polls} polls`);
        finish(B2);
        code = EXIT.FAILED;
        throw new Fail('key revoke not observed; see report');
      }
      afterRevoke = pk.value;
      B2.metrics['seconds from T0 to key set without KEY_A'] = fmtMs(pk.elapsedMs);
      B2.checks.push(...checkKeyRevoke(afterRevoke, keyA, keyB));
      B2.checks.push(...checkChain(after, await getChain(after.issuedAt), afterRevoke));
      if (privateKey) {
        const pl = await pollUntil(pollOpts(async () => {
          const l = await getLicence();
          if (l.kind === 'unauthenticated') die('GET /v1/license answered 401 (clock, key file or installation state); stopping');
          return { done: l.kind === 'licence' && l.keyId === keyB, value: l };
        }));
        B2.metrics['licence polls'] = pl.polls;
        if (pl.ok) {
          B2.metrics['seconds from T0 to licence signed by KEY_B'] = fmtMs(pl.elapsedMs);
          B2.metrics['licence revision'] = pl.value.revision ?? 'n/a';
          B2.checks.push(chk('consumer holds a licence signed by the new key', true));
        } else {
          B2.status = 'timeout';
          B2.notes.push(`licence still not on KEY_B after ${pl.polls} polls (${pl.reason}). Is the worker running? Check outbox.stuck.`);
          code = EXIT.FAILED;
        }
      }
      finish(B2);
    }

    // ---- C installation revoke
    const C = step('C', 'Installation revoke (TEST installation)');
    steps.push(C);
    await ask(rl, 'Wait for the NEXT TOTP code (30 s window), then press Enter: ');
    const w3 = await writeStep(rl, opts, {
      label: 'Installation revoke',
      method: 'POST',
      path: `/admin/v1/installations/${installationId}/revoke`,
      body: { reason: 'staging rotation/revoke drill' },
      ownerHow: `POST /admin/v1/installations/${installationId}/revoke with X-TOTP and body {"reason":"staging drill"} (or the revoke button on the installation page if the UI has one).`,
    });
    C.metrics = { T0: w3.t0Iso, 'T0 meaning': w3.how === 'script' ? 'start of the API call' : 'moment of Enter (upper bound)', 'call duration': fmtMs(w3.returnedMs) };
    if (privateKey) {
      let consecutive401 = 0;
      const pc = await pollUntil(pollOpts(async () => {
        const l = await getLicence();
        consecutive401 = l.kind === 'unauthenticated' ? consecutive401 + 1 : 0;
        if (consecutive401 >= 3) die('GET /v1/license answered 401 three times in a row (clock or key problem), stopping');
        return { done: l.kind === 'revoked', value: l };
      }));
      C.metrics['licence polls'] = pc.polls;
      if (pc.ok) {
        C.metrics['seconds from T0 to first 403 installation_revoked'] = fmtMs(pc.elapsedMs);
        if (w3.returnedMs !== null) C.metrics['seconds from end of the revoke call'] = fmtMs(Math.max(0, pc.elapsedMs - w3.returnedMs));
        C.checks.push(chk('consumer sees 403 installation_revoked', true));
      } else {
        C.status = 'timeout';
        C.notes.push(`no 403 after ${pc.polls} polls (${pc.reason}); last answer: ${pc.value?.kind}`);
        code = EXIT.FAILED;
      }
    } else C.notes.push('licence poll skipped (no key file); only the admin status below is checked');
    const after3 = (await http('GET', `/admin/v1/installations/${installationId}`)).json;
    C.checks.push(chk('admin API shows status revoked', after3?.status === 'revoked', `status ${after3?.status}`));
    finish(C);

    // ---- closing read
    const E = step('E', 'Final state');
    steps.push(E);
    try {
      const dash = (await http('GET', '/admin/v1/dashboard')).json;
      E.checks.push(chk('outbox is empty (stuck = 0)', dash?.outbox?.stuck === 0, `stuck ${dash?.outbox?.stuck}, pending ${dash?.outbox?.pending}`));
    } catch (e) {
      E.notes.push(`dashboard not read: ${e.message}`);
    }
    E.metrics['key ids published now'] = (await getKeySet()).ids.join(', ');
    finish(E);
  } catch (err) {
    if (code === EXIT.OK) code = /aborted/.test(err?.message ?? '') ? EXIT.ABORTED : EXIT.FAILED;
    const last = steps[steps.length - 1];
    if (last && last.status === 'running') {
      last.status = 'failed';
      last.notes.push(`stopped: ${err?.message ?? 'unexpected failure'}`);
      last.endedAt = ts();
    }
    console.error(`ERROR: ${err instanceof Fail ? err.message : err?.message ?? 'unexpected failure'}`);
  } finally {
    rl.close();
    const report = buildReport({ ...meta, finishedAt: ts() }, steps);
    const stamp = ts().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    writeFileSync(`drill-report-${stamp}.json`, JSON.stringify(report, null, 2));
    writeFileSync(`drill-report-${stamp}.md`, renderMarkdown(report));
    log(`Report: ./drill-report-${stamp}.json and .md`);
    if (code === EXIT.OK && !report.ok) code = EXIT.FAILED;
  }
  return code;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`ERROR: ${e.message}\n\n${HELP}`);
    return EXIT.USAGE;
  }
  if (opts.help) {
    console.log(HELP);
    return EXIT.OK;
  }
  base = (process.env.STAGING_API_URL ?? '').replace(/\/+$/, '');
  if (!base) {
    console.error('ERROR: STAGING_API_URL is not set');
    return EXIT.USAGE;
  }
  const refused = checkTarget(base, process.env.STAGING_ALLOWED_HOST ?? '');
  if (refused) {
    console.error(`ERROR: ${refused}`);
    return EXIT.USAGE;
  }
  installationId = opts.installation.toLowerCase();
  opts.installation = installationId;

  if (!opts.execute) {
    log(`DRY RUN (no network, nothing written). Target host: ${new URL(base).host}. Test installation: ${installationId}`);
    plan(opts).forEach((l, i) => log(`${i + 1}. ${l}`));
    log('Add --execute to run it. The owner supplies STAGING_OPERATOR_TOKEN and a TOTP for each write.');
    return EXIT.OK;
  }

  token = (process.env.STAGING_OPERATOR_TOKEN ?? '').trim();
  if (!token || /[\x00-\x1f\x7f\s]/.test(token)) {
    console.error('ERROR: STAGING_OPERATOR_TOKEN is missing or contains whitespace/control characters (the owner logs in and supplies it)');
    return EXIT.USAGE;
  }
  const keyFile = process.env.DRILL_INSTALLATION_KEY_FILE;
  if (keyFile) {
    try {
      privateKey = createPrivateKey(readFileSync(keyFile));
      if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519');
    } catch {
      console.error('ERROR: DRILL_INSTALLATION_KEY_FILE is unreadable or not an Ed25519 PKCS8 PEM (path and content are not printed)');
      return EXIT.USAGE;
    }
  }
  return run(opts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (c) => process.exit(c),
    (err) => {
      console.error(`ERROR: ${err?.message ?? 'unexpected failure'}`);
      process.exit(EXIT.FAILED);
    },
  );
}
