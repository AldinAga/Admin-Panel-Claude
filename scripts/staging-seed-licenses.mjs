#!/usr/bin/env node
// Seeds a TEST client set on STAGING with three licence states (ACTIVE, EXPIRED, SUSPENDED) through the
// real admin API, so every licence is issued by issueLicense and signed with the active key.
// Docs: docs/staging-license-seed.md. Plain Node 20 (global fetch), no dependencies, nothing to install.
//
//   node scripts/staging-seed-licenses.mjs <seed|status|cleanup> [--dry-run]       (the command is required)
//   node scripts/staging-seed-licenses.mjs flip <active|expired|suspended> <active|expired|suspended> [--dry-run]
//   node scripts/staging-seed-licenses.mjs --self-test      (offline: host guard, paging, client marker)
//
// Env (never in the repo, never printed):
//   STAGING_API_URL                 e.g. http://192.168.1.199:4100   (admin-api, not the web BFF)
//   STAGING_ALLOWED_HOST            optional; one exact extra host name (default: only 192.168.1.199 is allowed)
//   STAGING_OPERATOR_TOKEN          bearer token of an operator session, OR
//   STAGING_OPERATOR_EMAIL, STAGING_OPERATOR_PASSWORD, STAGING_OPERATOR_TOTP   (login; the code is single-use)
//   STAGING_SEED_PRODUCT_KEY        optional; required when staging has more than one active product
//   STAGING_SEED_PLAN_ID            optional; default: first active plan of that product
//   STAGING_SEED_KIND               optional; default on_prem (hosted is the other value)
import process from 'node:process';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DAY = 86_400_000;
const STATES = ['active', 'expired', 'suspended'];
const TARGETS = STATES.map((s) => ({
  key: s,
  client: `TEST-License-${s.toUpperCase()}`,
  installation: `TEST-POS-${s.toUpperCase()}`,
}));
const NOTE = 'TEST data for licence-state verification on staging. Safe to cancel and archive. See docs/staging-license-seed.md.';

// ---- host guard: staging NAS only, never production -------------------------------------------------
// Exact host match only: the NAS address, plus at most one named host the user passes explicitly
// (STAGING_ALLOWED_HOST). A substring such as "staging" proves nothing about who owns the name.
// "host." and "host" are the same name to DNS, so compare without the trailing dots.
// new URL() already turns decimal, hex, octal and mixed IPv4 forms (3232235975, 0xC0A801C7) into dotted
// form, so those reach the comparison as 192.168.1.199; IPv6 keeps its brackets and never matches.
export const normalizeHost = (h) => h.trim().toLowerCase().replace(/\.+$/, '');

export function checkTarget(raw, allowedHost = '') {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return 'STAGING_API_URL is not a valid URL';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'only http(s) is allowed';
  if (u.username || u.password) return 'credentials in the URL are not allowed';
  const host = normalizeHost(u.hostname);
  const extra = normalizeHost(allowedHost);
  // The extra host must be a plain DNS name: an IP literal (::1, 127.0.0.1, 3232235975, 0xC0A801C7) is refused.
  if (extra && (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(extra) || /(^|\.)(\d+|0x[0-9a-f]*)$/.test(extra))) {
    return 'STAGING_ALLOWED_HOST must be a host name, not an IP address';
  }
  if (/(^|\.)ald1n\.com$/.test(host) || host.includes('prod') || /(^|\.)ald1n\.com$/.test(extra) || extra.includes('prod')) {
    return `refusing "${host}": production host`;
  }
  if (host !== '192.168.1.199' && !(extra && host === extra)) {
    return `refusing "${host}": only 192.168.1.199 (or the host named in STAGING_ALLOWED_HOST) is allowed`;
  }
  return null;
}

export async function selfTest() {
  assert.equal(normalizeHost(' Staging.LAN... '), 'staging.lan');
  for (const ok of [
    'http://192.168.1.199:4100',
    'http://192.168.1.199.:4100',
    'http://3232235975:4100', // decimal form of 192.168.1.199
    'http://0xC0A801C7:4100', // hex form
    'http://0xC0.168.1.199:4100', // mixed hex/decimal
    'http://0300.0250.1.199:4100', // octal parts
  ]) {
    assert.equal(checkTarget(ok), null, ok);
  }
  // Stripping the trailing dot is what makes these pass: without it "staging.lan." !== "staging.lan".
  assert.equal(checkTarget('http://staging.lan:4100', 'staging.lan'), null);
  assert.equal(checkTarget('http://staging.lan.:4100', 'staging.lan'), null);
  assert.equal(checkTarget('http://staging.lan:4100', 'Staging.lan.'), null);
  assert.equal(checkTarget('http://staging.lan.:4100', 'Staging.lan.'), null);
  for (const bad of [
    'http://3232235974:4100', // decimal 192.168.1.198
    'http://0xC0A801C6:4100',
    'http://[::1]:4100',
    'http://[::1]',
    'http://[::ffff:192.168.1.199]:4100', // IPv4-mapped IPv6 is not the NAS address string
    'http://[0:0:0:0:0:0:0:1]',
    'http://127.1',
    'http://2130706433', // 127.0.0.1 as decimal
    'https://admin.ald1n.com',
    'https://pos.ald1n.com',
    'https://staging.ald1n.com',
    'https://staging.ald1n.com.',
    'https://staging.ald1n.com...',
    'https://STAGING.ALD1N.COM.:443',
    'https://staging.evil.com',
    'https://admin-staging.example.net',
    'http://staging.lan:4100', // contains "staging" but is not allowed without STAGING_ALLOWED_HOST
    'http://192.168.1.198:4100',
    'http://localhost:4100',
    'http://prod-staging.lan',
    'http://192.168.1.199.evil.com',
    'http://user:pw@192.168.1.199',
    'ftp://192.168.1.199',
    'not a url',
  ]) {
    assert.notEqual(checkTarget(bad), null, bad);
  }
  assert.notEqual(checkTarget('https://staging.ald1n.com', 'staging.ald1n.com'), null);
  assert.notEqual(checkTarget('https://staging.ald1n.com.', 'staging.ald1n.com.'), null);
  assert.notEqual(checkTarget('http://192.168.1.199', 'admin.ald1n.com'), null);
  assert.notEqual(checkTarget('http://staging.evil.com', 'staging.lan'), null);
  // The extra host is a name, never an IP literal (otherwise ALLOWED_HOST=[::1] would allow localhost).
  for (const [url, extra] of [
    ['http://[::1]:4100', '::1'],
    ['http://[::1]:4100', '[::1]'],
    ['http://127.0.0.1:4100', '127.0.0.1'],
    ['http://2130706433', '2130706433'],
    ['http://192.168.1.198', '0xC0A801C6'],
    ['http://127.1', '127.1'],
  ]) {
    assert.match(checkTarget(url, extra) ?? '', /must be a host name/, `${url} + ${extra}`);
  }

  // Paging (stub fetch): a repeated cursor and an endless chain both stop with a clear error.
  const realFetch = globalThis.fetch;
  const realBase = base;
  try {
    base = 'http://192.168.1.199:4100';
    const serve = (pageFor) => {
      let n = 0;
      globalThis.fetch = async () => new Response(JSON.stringify(pageFor(n++)), { status: 200 });
    };
    serve((n) => (n === 0 ? { items: [1], nextCursor: 'a' } : { items: [2], nextCursor: null }));
    assert.deepEqual(await all('/x?limit=1'), [1, 2]);
    serve(() => ({ items: [1], nextCursor: 'same' }));
    await assert.rejects(all('/x?limit=1'), /repeated a cursor/);
    serve((n) => ({ items: [n], nextCursor: `c${n}` }));
    await assert.rejects(all('/x?limit=1'), /more than 200 pages/);
    serve(() => ({ nextCursor: null }));
    await assert.rejects(all('/x?limit=1'), /no items list/);

    // Client marker: a same-name client without the script's note is never touched.
    const sel = TARGETS[0];
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(`${init.method} ${url}`);
      return new Response(JSON.stringify({ items: [{ id: 'c1', name: sel.client, notes: 'a real customer', status: 'active' }], nextCursor: null }), { status: 200 });
    };
    await assert.rejects(ensureClient(sel, []), /not created by this script/);
    await assert.rejects(statusOne(sel), /not created by this script/);
    assert.ok(calls.every((c) => c.startsWith('GET ')), calls.join(', '));
    globalThis.fetch = async () => new Response(JSON.stringify({ items: [{ id: 'c1', name: sel.client, notes: NOTE, status: 'active' }], nextCursor: null }), { status: 200 });
    assert.equal((await ensureClient(sel, [])).id, 'c1');
  } finally {
    globalThis.fetch = realFetch;
    base = realBase;
  }
  console.log('self-test ok: host guard, paging, client marker');
}

class Fail extends Error {}
function die(msg) {
  throw new Fail(msg);
}

// ---- state set by main() ----------------------------------------------------------------------------
let command;
let rest;
let base = '';
let host = '';
let token = '';

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) {
    if (args.length > 1) die('--self-test takes no other argument');
    return selfTest();
  }
  const unknownFlag = args.find((a) => a.startsWith('-') && a !== '--dry-run');
  if (unknownFlag) die(`unknown option "${unknownFlag}" (only --dry-run and --self-test exist)`);
  const dryRun = args.includes('--dry-run');
  [command, ...rest] = args.filter((a) => !a.startsWith('-'));
  if (!['seed', 'status', 'flip', 'cleanup'].includes(command ?? '')) die('give a command: seed | status | cleanup | flip <state> <state>');
  if (command === 'flip') {
    const [t, s] = rest;
    if (rest.length !== 2 || !TARGETS.some((x) => x.key === t) || !STATES.includes(s)) die('usage: flip <active|expired|suspended> <active|expired|suspended> (exactly two arguments)');
  } else if (rest.length > 0) die(`unexpected argument "${rest[0]}"`);

  base = (process.env.STAGING_API_URL ?? '').replace(/\/+$/, '');
  if (!base) die('STAGING_API_URL is not set');
  const refused = checkTarget(base, process.env.STAGING_ALLOWED_HOST ?? '');
  if (refused) die(refused);
  host = new URL(base).host;

  if (dryRun) return printPlan();

  token = (process.env.STAGING_OPERATOR_TOKEN ?? '').trim();
  if (/[\x00-\x1f\x7f\s]/.test(token)) die('STAGING_OPERATOR_TOKEN contains whitespace or control characters');
  await run();
}

// ---- HTTP -------------------------------------------------------------------------------------------
async function http(method, path, body, auth = true) {
  let res;
  try {
    res = await fetch(base + path, {
      method,
      redirect: 'manual', // a redirect must never carry the token to another host
      signal: AbortSignal.timeout(20_000),
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(auth ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    // Deliberately not err.message or err.cause: they can echo header values.
    throw new Error(`${method} ${path} failed (${err?.name ?? 'error'}): no response`);
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`${method} ${path} -> redirect ${res.status}, refusing to follow`);
  const text = await res.text();
  // The login call (auth=false) never echoes a body: it could carry a token or session data.
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}${auth ? ' ' + text.slice(0, 300) : ''}`);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${method} ${path} -> ${res.status} but the body is not JSON`); // not the parser message: it quotes the body
  }
}

async function login() {
  if (token) return;
  const { STAGING_OPERATOR_EMAIL: email, STAGING_OPERATOR_PASSWORD: password, STAGING_OPERATOR_TOTP: totp } = process.env;
  if (!email || !password || !totp) die('set STAGING_OPERATOR_TOKEN, or STAGING_OPERATOR_EMAIL + STAGING_OPERATOR_PASSWORD + STAGING_OPERATOR_TOTP');
  const res = await http('POST', '/admin/v1/auth/login', { email, password, totp }, false);
  const t = typeof res?.token === 'string' ? res.token.trim() : '';
  if (!t || /[\x00-\x1f\x7f\s]/.test(t)) die('login succeeded but the response has no usable "token" field (response not printed); use STAGING_OPERATOR_TOKEN or check the login flow');
  token = t;
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
// Every page: if the API ignored a filter, a first page alone could miss a TEST client and create a duplicate.
const MAX_PAGES = 200;
async function all(path) {
  const items = [];
  const seen = new Set();
  let cursor = null;
  do {
    if (seen.size >= MAX_PAGES) die(`${path.split('?')[0]}: more than ${MAX_PAGES} pages, stopping`);
    const page = await http('GET', path + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''));
    if (!Array.isArray(page?.items)) die(`${path.split('?')[0]}: response has no items list`);
    items.push(...page.items);
    cursor = page.nextCursor ?? null;
    if (cursor !== null) {
      if (seen.has(cursor)) die(`${path.split('?')[0]}: the API repeated a cursor, stopping`);
      seen.add(cursor);
    }
  } while (cursor);
  return items;
}

// ---- domain -----------------------------------------------------------------------------------------
async function pickProduct() {
  const products = (await all('/admin/v1/products?limit=200')).filter((p) => p.status === 'active');
  const key = process.env.STAGING_SEED_PRODUCT_KEY;
  const product = key ? products.find((p) => p.key === key) : products.length === 1 ? products[0] : undefined;
  if (!product) die(`choose the product: set STAGING_SEED_PRODUCT_KEY to one of: ${products.map((p) => p.key).join(', ') || '(no active products)'}`);
  const plans = (await all(`/admin/v1/products/${product.id}/plans?limit=200`)).filter((p) => p.active);
  const plan = process.env.STAGING_SEED_PLAN_ID ? plans.find((p) => p.id === process.env.STAGING_SEED_PLAN_ID) : plans[0];
  if (!plan) die('no active plan found (set STAGING_SEED_PLAN_ID)');
  const wanted = process.env.STAGING_SEED_KIND ?? 'on_prem';
  const kind = product.deliveryKinds.includes(wanted) ? wanted : product.deliveryKinds[0];
  return { product, plan, kind };
}

// What each licence state means for the subscription. The expired period ends beyond the product's
// grace days, so the licence is already past grace when it is issued.
const periodFor = (state, product, now) =>
  state === 'expired'
    ? { start: now - (product.graceDays + 32) * DAY, end: now - (product.graceDays + 2) * DAY }
    : { start: now - DAY, end: now + 365 * DAY };

const matches = (sub, state, now) =>
  state === 'suspended'
    ? sub.status === 'suspended'
    : state === 'expired'
      ? Date.parse(sub.currentPeriodEnd) < now
      : sub.status === 'active' && Date.parse(sub.currentPeriodEnd) > now + 30 * DAY;

// The client name is not unique in the schema, so a name match alone proves nothing. Only a client
// carrying the note this script writes on create is ours; anything else is left alone.
async function findTestClient(t) {
  const found = (await all(`/admin/v1/clients?limit=200&q=${encodeURIComponent(t.client)}`)).find((c) => c.name === t.client);
  if (found && found.notes !== NOTE) {
    die(`a client named "${t.client}" exists (id ${found.id}) but was not created by this script (its notes differ); refusing to change, cancel or archive it. Rename it or remove it by hand`);
  }
  return found;
}

async function ensureClient(t, rows) {
  const found = await findTestClient(t);
  if (!found) {
    const c = await http('POST', '/admin/v1/clients', { name: t.client, notes: NOTE });
    rows.push(`created client ${t.client}`);
    return c;
  }
  if (found.status === 'archived') {
    rows.push(`unarchived client ${t.client}`);
    return http('PATCH', `/admin/v1/clients/${found.id}`, { status: 'active' });
  }
  return found;
}

const liveSubscriptions = async (client) =>
  (await all(`/admin/v1/clients/${client.id}/subscriptions?limit=200`)).filter((s) => s.status !== 'cancelled');
const liveSubscription = async (client) => (await liveSubscriptions(client))[0];

async function installationsOf(client, subscriptionId) {
  return (await all(`/admin/v1/installations?limit=200&clientId=${client.id}`)).filter(
    (i) => i.subscriptionId === subscriptionId && i.status !== 'revoked',
  );
}

async function seedOne(t, ctx, now) {
  const notes = [];
  const client = await ensureClient(t, notes);
  let sub = await liveSubscription(client);
  const period = periodFor(t.key, ctx.product, now);
  if (!sub) {
    // Always created live (the installation needs a live subscription); suspended is applied after activation.
    const p = t.key === 'suspended' ? periodFor('active', ctx.product, now) : period;
    sub = await http('POST', `/admin/v1/clients/${client.id}/subscriptions`, {
      planId: ctx.plan.id,
      status: 'active',
      currentPeriodStart: iso(p.start),
      currentPeriodEnd: iso(p.end),
    });
    notes.push('created subscription');
  }
  let inst = (await installationsOf(client, sub.id))[0];
  let code = null;
  if (!inst) {
    if (!['trial', 'active'].includes(sub.status)) {
      notes.push(`subscription is ${sub.status}: flip it to active first, then rerun, to create an installation`);
    } else {
      const created = await http('POST', `/admin/v1/subscriptions/${sub.id}/installations`, { kind: ctx.kind, name: t.installation });
      inst = created;
      code = { value: created.activationCode, expiresAt: created.activationCodeExpiresAt };
      // Printed at once: the code is never shown again, and a later failure must not lose it.
      console.log(`${t.client}: installation ${created.id} created, activation code ${code.value} (valid until ${code.expiresAt})`);
      notes.push('created installation');
    }
  }
  if (t.key === 'suspended') {
    if (sub.status !== 'suspended' && inst?.status === 'active') {
      sub = await http('PATCH', `/admin/v1/clients/${client.id}/subscriptions/${sub.id}`, { status: 'suspended', reason: 'Staging seed', expectedStatus: sub.status });
      notes.push('suspended subscription (installation was activated)');
    } else if (sub.status !== 'suspended') {
      notes.push('WAITING: activate the installation on the POS, then rerun to suspend');
    }
  } else if (!matches(sub, t.key, now)) {
    sub = await http('PATCH', `/admin/v1/clients/${client.id}/subscriptions/${sub.id}`, {
      status: 'active',
      expectedStatus: sub.status, // same for a status change: the API wants the status that was seen
      currentPeriodStart: iso(period.start),
      currentPeriodEnd: iso(period.end),
      expectedPeriodEnd: sub.currentPeriodEnd, // the API refuses an end change that does not say which end it saw
    });
    notes.push(`moved subscription to ${t.key}`);
  }
  return { t, client, sub, inst, code, notes };
}

async function statusOne(t) {
  const client = await findTestClient(t);
  if (!client) return { t, notes: ['not seeded'] };
  const sub = await liveSubscription(client);
  const inst = sub ? (await installationsOf(client, sub.id))[0] : undefined;
  return { t, client, sub, inst, code: null, notes: [] };
}

function show(results) {
  for (const r of results) {
    console.log(`\n[${r.t.key.toUpperCase()}] ${r.t.client}`);
    if (!r.client) {
      console.log(`  ${r.notes.join('; ')}`);
      continue;
    }
    console.log(`  client id        ${r.client.id}`);
    if (r.sub) console.log(`  subscription     ${r.sub.id}  status=${r.sub.status}  period end=${r.sub.currentPeriodEnd}`);
    else console.log('  subscription     (none live)');
    if (r.inst) console.log(`  installation id  ${r.inst.id}  name=${r.inst.name}  status=${r.inst.status}`);
    else console.log('  installation     (none)');
    if (r.code) console.log(`  activation code  ${r.code.value}  (valid until ${r.code.expiresAt}; shown only now)`);
    else if (r.inst?.status === 'pending') console.log('  activation code  not shown again; see docs/staging-license-seed.md ("Lost code")');
    for (const n of r.notes) console.log(`  - ${n}`);
  }
}

function printPlan() {
  console.log(`DRY RUN (no network). Target host: ${host}. Command: ${command}${command === 'flip' ? ' ' + rest.join(' ') : ''}`);
  if (command === 'seed') {
    for (const t of TARGETS) {
      console.log(`- client "${t.client}": look up by exact name, create if missing (unarchive if archived); refuse if the found client lacks this script's note`);
      console.log(`  live subscription: look up, create if missing; installation "${t.installation}": look up, create if missing`);
      console.log(`  state: ${t.key === 'active' ? 'status active, period ends in 365 days' : t.key === 'expired' ? 'status active, period ended (product grace days + 2) days ago' : 'created active, then status suspended once the installation is activated'}`);
    }
  } else if (command === 'status') console.log('- read-only: lists the three TEST clients, subscriptions and installations');
  else if (command === 'flip') console.log(`- PATCH the subscription of ${rest[0]} to state ${rest[1]}`);
  else console.log('- cancel every live TEST subscription and archive the three TEST clients (no installation is revoked)');
}

// ---- run --------------------------------------------------------------------------------------------
async function run() {
await login();
const now = Date.now();
console.log(`Target ${host}; command ${command}`);

if (command === 'status') {
  show(await Promise.all(TARGETS.map(statusOne)));
} else if (command === 'seed') {
  const ctx = await pickProduct();
  console.log(`Product ${ctx.product.key}, plan "${ctx.plan.name}", kind ${ctx.kind}`);
  const results = [];
  for (const t of TARGETS) results.push(await seedOne(t, ctx, now)); // sequential: the first failure stops the run
  show(results);
} else if (command === 'flip') {
  const [which, state] = rest;
  const t = TARGETS.find((x) => x.key === which);
  const r = await statusOne(t);
  if (!r.sub) die(`${t.client} has no live subscription; run seed first`);
  const product = (await all('/admin/v1/products?limit=200')).find((p) => p.id === r.sub.productId);
  const body = state === 'suspended' ? { status: 'suspended', reason: 'Staging seed', expectedStatus: r.sub.status } : (({ start, end }) => ({ status: 'active', expectedStatus: r.sub.status, currentPeriodStart: iso(start), currentPeriodEnd: iso(end), expectedPeriodEnd: r.sub.currentPeriodEnd }))(periodFor(state, product, now));
  await http('PATCH', `/admin/v1/clients/${r.client.id}/subscriptions/${r.sub.id}`, body);
  show([await statusOne(t)]);
  console.log('\nThe worker reissues the licence from the outbox; the POS sees it on its next licence fetch.');
} else {
  for (const t of TARGETS) {
    const r = await statusOne(t);
    if (!r.client) continue;
    for (const s of await liveSubscriptions(r.client)) {
      await http('PATCH', `/admin/v1/clients/${r.client.id}/subscriptions/${s.id}`, { status: 'cancelled', reason: 'Staging seed cleanup', expectedStatus: s.status });
    }
    await http('PATCH', `/admin/v1/clients/${r.client.id}`, { status: 'archived' });
    console.log(`cleaned ${t.client}`);
  }
  console.log('Installations are not revoked (that needs a fresh TOTP); see docs/staging-license-seed.md.');
}
}

// Importing this module (tests, tooling) runs nothing; only `node scripts/staging-seed-licenses.mjs` does.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`ERROR: ${err instanceof Fail ? err.message : err?.message ?? 'unexpected failure'}`);
    process.exit(1);
  });
}
