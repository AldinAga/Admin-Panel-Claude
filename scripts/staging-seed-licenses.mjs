#!/usr/bin/env node
// Seeds a TEST client set on STAGING with three licence states (ACTIVE, EXPIRED, SUSPENDED) through the
// real admin API, so every licence is issued by issueLicense and signed with the active key.
// Docs: docs/staging-license-seed.md. Plain Node 20 (global fetch), no dependencies, nothing to install.
//
//   node scripts/staging-seed-licenses.mjs [seed|status|flip <target> <state>|cleanup] [--dry-run]
//   node scripts/staging-seed-licenses.mjs --self-test      (offline, checks the host guard only)
//
// Env (never in the repo, never printed):
//   STAGING_API_URL                 e.g. http://192.168.1.199:4100   (admin-api, not the web BFF)
//   STAGING_OPERATOR_TOKEN          bearer token of an operator session, OR
//   STAGING_OPERATOR_EMAIL, STAGING_OPERATOR_PASSWORD, STAGING_OPERATOR_TOTP   (login; the code is single-use)
//   STAGING_SEED_PRODUCT_KEY        optional; required when staging has more than one active product
//   STAGING_SEED_PLAN_ID            optional; default: first active plan of that product
//   STAGING_SEED_KIND               optional; default on_prem (hosted is the other value)
import process from 'node:process';
import assert from 'node:assert/strict';

const DAY = 86_400_000;
const STATES = ['active', 'expired', 'suspended'];
const TARGETS = STATES.map((s) => ({
  key: s,
  client: `TEST-License-${s.toUpperCase()}`,
  installation: `TEST-POS-${s.toUpperCase()}`,
}));
const NOTE = 'TEST data for licence-state verification on staging. Safe to cancel and archive. See docs/staging-license-seed.md.';

// ---- host guard: staging NAS only, never production -------------------------------------------------
export function checkTarget(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return 'STAGING_API_URL is not a valid URL';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'only http(s) is allowed';
  if (u.username || u.password) return 'credentials in the URL are not allowed';
  const host = u.hostname.toLowerCase();
  if (/(^|\.)ald1n\.com$/.test(host) || host.includes('prod')) return `refusing "${host}": production host`;
  if (host !== '192.168.1.199' && !host.includes('staging')) {
    return `refusing "${host}": not the staging NAS (192.168.1.199) and the name does not contain "staging"`;
  }
  return null;
}

if (process.argv.includes('--self-test')) {
  for (const ok of ['http://192.168.1.199:4100', 'http://staging.lan:4100', 'https://admin-staging.example.net']) {
    assert.equal(checkTarget(ok), null, ok);
  }
  for (const bad of [
    'https://admin.ald1n.com',
    'https://pos.ald1n.com',
    'https://staging.ald1n.com',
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
  console.log('self-test ok: host guard');
  process.exit(0);
}

// ---- arguments --------------------------------------------------------------------------------------
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const [command = 'seed', ...rest] = args.filter((a) => !a.startsWith('--'));
if (!['seed', 'status', 'flip', 'cleanup'].includes(command)) die(`unknown command "${command}"`);
if (command === 'flip') {
  const [t, s] = rest;
  if (!TARGETS.some((x) => x.key === t) || !STATES.includes(s)) die('usage: flip <active|expired|suspended> <active|expired|suspended>');
}

function die(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

const base = (process.env.STAGING_API_URL ?? '').replace(/\/+$/, '');
if (!base) die('STAGING_API_URL is not set');
const refused = checkTarget(base);
if (refused) die(refused);
const host = new URL(base).host;

if (dryRun) {
  printPlan();
  process.exit(0);
}

// ---- HTTP -------------------------------------------------------------------------------------------
let token = process.env.STAGING_OPERATOR_TOKEN ?? '';

async function http(method, path, body, auth = true) {
  const res = await fetch(base + path, {
    method,
    redirect: 'manual', // a redirect must never carry the token to another host
    signal: AbortSignal.timeout(20_000),
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(auth ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status >= 300 && res.status < 400) throw new Error(`${method} ${path} -> redirect ${res.status}, refusing to follow`);
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function login() {
  if (token) return;
  const { STAGING_OPERATOR_EMAIL: email, STAGING_OPERATOR_PASSWORD: password, STAGING_OPERATOR_TOTP: totp } = process.env;
  if (!email || !password || !totp) die('set STAGING_OPERATOR_TOKEN, or STAGING_OPERATOR_EMAIL + STAGING_OPERATOR_PASSWORD + STAGING_OPERATOR_TOTP');
  token = (await http('POST', '/admin/v1/auth/login', { email, password, totp }, false)).token;
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const all = async (path) => (await http('GET', path)).items; // first page (limit 200) is plenty for TEST data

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

async function ensureClient(t, rows) {
  const found = (await all(`/admin/v1/clients?limit=200&q=${encodeURIComponent(t.client)}`)).find((c) => c.name === t.client);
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

async function liveSubscription(client) {
  return (await all(`/admin/v1/clients/${client.id}/subscriptions?limit=200`)).find((s) => s.status !== 'cancelled');
}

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
      notes.push('created installation');
    }
  }
  if (t.key === 'suspended') {
    if (sub.status !== 'suspended' && inst?.status === 'active') {
      sub = await http('PATCH', `/admin/v1/clients/${client.id}/subscriptions/${sub.id}`, { status: 'suspended' });
      notes.push('suspended subscription (installation was activated)');
    } else if (sub.status !== 'suspended') {
      notes.push('WAITING: activate the installation on the POS, then rerun to suspend');
    }
  } else if (!matches(sub, t.key, now) && sub.status !== 'cancelled') {
    sub = await http('PATCH', `/admin/v1/clients/${client.id}/subscriptions/${sub.id}`, {
      status: 'active',
      currentPeriodStart: iso(period.start),
      currentPeriodEnd: iso(period.end),
    });
    notes.push(`moved subscription to ${t.key}`);
  }
  return { t, client, sub, inst, code, notes };
}

async function statusOne(t) {
  const client = (await all(`/admin/v1/clients?limit=200&q=${encodeURIComponent(t.client)}`)).find((c) => c.name === t.client);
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
      console.log(`- client "${t.client}": look up by exact name, create if missing (unarchive if archived)`);
      console.log(`  live subscription: look up, create if missing; installation "${t.installation}": look up, create if missing`);
      console.log(`  state: ${t.key === 'active' ? 'status active, period ends in 365 days' : t.key === 'expired' ? 'status active, period ended (product grace days + 2) days ago' : 'created active, then status suspended once the installation is activated'}`);
    }
  } else if (command === 'status') console.log('- read-only: lists the three TEST clients, subscriptions and installations');
  else if (command === 'flip') console.log(`- PATCH the subscription of ${rest[0]} to state ${rest[1]}`);
  else console.log('- cancel every live TEST subscription and archive the three TEST clients (no installation is revoked)');
}

// ---- run --------------------------------------------------------------------------------------------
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
  const body = state === 'suspended' ? { status: 'suspended' } : (({ start, end }) => ({ status: 'active', currentPeriodStart: iso(start), currentPeriodEnd: iso(end) }))(periodFor(state, product, now));
  await http('PATCH', `/admin/v1/clients/${r.client.id}/subscriptions/${r.sub.id}`, body);
  show([await statusOne(t)]);
  console.log('\nThe worker reissues the licence from the outbox; the POS sees it on its next licence fetch.');
} else {
  for (const t of TARGETS) {
    const r = await statusOne(t);
    if (!r.client) continue;
    if (r.sub) await http('PATCH', `/admin/v1/clients/${r.client.id}/subscriptions/${r.sub.id}`, { status: 'cancelled' });
    await http('PATCH', `/admin/v1/clients/${r.client.id}`, { status: 'archived' });
    console.log(`cleaned ${t.client}`);
  }
  console.log('Installations are not revoked (that needs a fresh TOTP); see docs/staging-license-seed.md.');
}
