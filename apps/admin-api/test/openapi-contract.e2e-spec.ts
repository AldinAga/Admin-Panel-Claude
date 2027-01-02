import { INestApplication } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { generateSigningKeyPair } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { hashCode } from '../src/installations/activation-code';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { activatedInstallation, ActivatedInstallation, signedRequest } from './installation-fixtures';
import { seedSubscription } from './license-fixtures';

// docs/openapi/v1.json is the contract for the installation API. This spec holds the running app to it in three
// ways: the set of /v1 routes, the request bodies (each documented field is accepted, each required field is
// enforced, an unknown field is refused) and the responses (status and shape of what comes back). A rename, a new
// required field or a route nobody documented turns it red.
//
// The service-token routes are not in the document (they are described in docs/admin-api.md). They are listed here so
// that adding any /v1 route forces a decision: document it in the OpenAPI file or list it as a service route.
const SERVICE_ROUTES = [
  // Public and rate limited like /v1/keys: counts and a status, no client or installation data (health.controller.ts).
  'GET /v1/health/alerts',
  'GET /v1/products/:productKey/changes',
  'GET /v1/products/:productKey/clients/:clientId',
  'GET /v1/products/:productKey/subscriptions/:subscriptionId/owner-invite',
  'POST /v1/licenses/check',
  'POST /v1/products/:productKey/installations',
  'POST /v1/products/:productKey/manifests',
  'POST /v1/products/:productKey/releases',
  'POST /v1/products/:productKey/subscriptions/:subscriptionId/owner-invite/claim',
];

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

type Json = any; // The OpenAPI document is read as untyped JSON on purpose.
const doc: Json = JSON.parse(readFileSync(resolve(__dirname, '../../../docs/openapi/v1.json'), 'utf8'));

function deref(schema: Json): Json {
  if (schema && typeof schema.$ref === 'string') {
    const target = schema.$ref.replace(/^#\//, '').split('/').reduce((node: Json, key: string) => node?.[key], doc);
    if (!target) throw new Error(`Unresolved reference ${schema.$ref}`);
    return deref(target);
  }
  return schema;
}

const typeOf = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;

// The part of JSON Schema the document uses. Returns the problems found; an empty list means the value conforms.
function validate(schemaIn: Json, value: unknown, at = '$'): string[] {
  const schema = deref(schemaIn);
  const errors: string[] = [];
  if (schema.oneOf) {
    const hits = schema.oneOf.filter((s: Json) => validate(s, value, at).length === 0).length;
    return hits === 1 ? [] : [`${at}: matches ${hits} of the oneOf branches, expected exactly 1`];
  }
  if (schema.type) {
    const allowed: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    const ok = allowed.includes(actual) || (actual === 'integer' && allowed.includes('number'));
    if (!ok) return [`${at}: expected ${allowed.join('|')}, got ${actual}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} is not in the enum`);
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: does not match ${schema.pattern}`);
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength}`);
    if (schema.format === 'uuid' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) errors.push(`${at}: not a UUID`);
    if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) errors.push(`${at}: not a date-time`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: above ${schema.maximum}`);
  }
  if (Array.isArray(value) && schema.items) value.forEach((item, i) => errors.push(...validate(schema.items, item, `${at}[${i}]`)));
  if (typeOf(value) === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in obj)) errors.push(`${at}.${key}: required but missing`);
    const props = schema.properties ?? {};
    for (const [key, v] of Object.entries(obj)) {
      if (key in props) errors.push(...validate(props[key], v, `${at}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${at}.${key}: not in the document`);
      else if (schema.additionalProperties) errors.push(...validate(schema.additionalProperties, v, `${at}.${key}`));
    }
  }
  return errors;
}

// Every path of a required key in `value` as described by `schema`, so each can be removed in turn.
function requiredPaths(schemaIn: Json, value: unknown, prefix: string[] = []): string[][] {
  const schema = deref(schemaIn);
  if (typeOf(value) !== 'object' || !schema.properties) return [];
  const obj = value as Record<string, unknown>;
  const out: string[][] = [];
  for (const key of schema.required ?? []) out.push([...prefix, key]);
  for (const [key, v] of Object.entries(obj)) if (key in schema.properties) out.push(...requiredPaths(schema.properties[key], v, [...prefix, key]));
  return out;
}

function without(body: Json, path: string[]): Json {
  const copy = JSON.parse(JSON.stringify(body));
  let node = copy;
  for (const key of path.slice(0, -1)) node = node[key];
  delete node[path[path.length - 1]];
  return copy;
}

const documentedRoutes = (): string[] =>
  Object.entries<Json>(doc.paths).flatMap(([path, ops]) =>
    Object.keys(ops).map((method) => `${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`),
  );

interface ExpressLayer {
  route?: { path: string; methods: Record<string, boolean> };
}

function liveV1Routes(app: INestApplication): string[] {
  const router = (app.getHttpAdapter().getInstance() as { _router?: { stack: ExpressLayer[] } })._router;
  const found = new Set<string>();
  for (const layer of router?.stack ?? []) {
    if (!layer.route) continue;
    const { path, methods } = layer.route;
    if (path !== '/v1' && !path.startsWith('/v1/')) continue;
    for (const [method, on] of Object.entries(methods)) if (on) found.add(`${method.toUpperCase()} ${path}`);
  }
  return [...found].sort();
}

describe('OpenAPI contract for /v1 (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openapi-keys-e2e-'));
    process.env.SIGNING_KEYS_DIR = dir;
    process.env.DATABASE_URL = testDatabaseUrl();
    ({ app, db } = await createTestApp());
    keys = app.get(KeysService);
  });
  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
    for (const [name, v] of [['SIGNING_KEYS_DIR', saved.dir], ['DATABASE_URL', saved.url]] as const) {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    }
  });
  beforeEach(async () => {
    await resetDb(db);
    await keys.rotate(SYSTEM_ACTOR);
  });

  // The documented response for a status; fails when the status is not documented at all.
  function responseSchema(method: string, path: string, status: number): Json {
    const responses = doc.paths[path][method].responses;
    const entry = responses[String(status)];
    if (!entry) throw new Error(`${method.toUpperCase()} ${path} answered ${status}, which the document does not list (${Object.keys(responses).join(', ')})`);
    return deref(entry).content?.['application/json']?.schema;
  }
  function conforms(method: string, path: string, res: { status: number; body: unknown }): void {
    const schema = responseSchema(method, path, res.status);
    if (schema) expect(validate(schema, res.body)).toEqual([]);
  }
  const requestSchema = (method: string, path: string): Json => doc.paths[path][method].requestBody.content['application/json'].schema;
  const example = (method: string, path: string): Json => doc.paths[path][method].requestBody.content['application/json'].example;

  function signedGet(i: ActivatedInstallation, path: string, extra: Record<string, string> = {}) {
    const r = signedRequest(i, { path });
    return http().get(path).set(r.headers).set(extra);
  }
  function signedPost(i: ActivatedInstallation, path: string, body: unknown) {
    const raw = JSON.stringify(body);
    const r = signedRequest(i, { method: 'POST', path, body: raw });
    return http().post(path).set(r.headers).set('Content-Type', 'application/json').send(raw);
  }

  it('documents exactly the installation routes; every other /v1 route is a listed service route', () => {
    const live = liveV1Routes(app);
    // An enumeration that read nothing would pass the comparisons below vacuously.
    expect(live.length).toBeGreaterThanOrEqual(14);
    const documented = documentedRoutes().sort();
    expect(documented).toHaveLength(6);
    expect(documented.filter((r) => !live.includes(r))).toEqual([]);
    expect(live.filter((r) => !documented.includes(r)).sort()).toEqual([...SERVICE_ROUTES].sort());
  });

  it('every documented example is itself valid against its own request schema', () => {
    for (const [path, ops] of Object.entries<Json>(doc.paths)) {
      for (const [method, op] of Object.entries<Json>(ops)) {
        if (!op.requestBody) continue;
        expect(validate(requestSchema(method, path), example(method, path))).toEqual([]);
      }
    }
  });

  describe('GET /v1/keys', () => {
    it('answers the documented shapes for the latest set, a page, and a bad `since`', async () => {
      const latest = await http().get('/v1/keys');
      expect(latest.status).toBe(200);
      conforms('get', '/v1/keys', latest);
      const page = await http().get('/v1/keys').query({ since: '1970-01-01T00:00:00Z' });
      expect(page.status).toBe(200);
      expect(page.body).toHaveProperty('keySets');
      conforms('get', '/v1/keys', page);
      const bad = await http().get('/v1/keys').query({ since: 'yesterday' });
      expect(bad.status).toBe(400);
      conforms('get', '/v1/keys', bad);
    });
  });

  describe('GET /v1/license', () => {
    it('returns the envelope, then 304 for the revision the client holds', async () => {
      const i = await activatedInstallation(db, keys);
      const res = await signedGet(i, '/v1/license');
      expect(res.status).toBe(200);
      conforms('get', '/v1/license', res);
      const again = await signedGet(i, '/v1/license', { 'If-None-Match': res.headers.etag });
      expect(again.status).toBe(304);
      conforms('get', '/v1/license', again);
    });

    it('answers the documented error for an unknown installation', async () => {
      const i = await activatedInstallation(db, keys);
      const r = signedRequest(i, { path: '/v1/license', installationId: '11111111-1111-4111-8111-111111111111' });
      const res = await http().get(r.path).set(r.headers);
      expect(res.status).toBe(401);
      conforms('get', '/v1/license', res);
    });
  });

  describe('POST /v1/heartbeat', () => {
    const path = '/v1/heartbeat';

    it('accepts the documented example and answers the documented shape', async () => {
      const i = await activatedInstallation(db, keys);
      const res = await signedPost(i, path, example('post', path));
      expect(res.status).toBe(200);
      conforms('post', path, res);
    });

    it('accepts the minimal body: only `version` is required', async () => {
      const i = await activatedInstallation(db, keys);
      const res = await signedPost(i, path, { version: '1.0.0' });
      expect(res.status).toBe(200);
      conforms('post', path, res);
    });

    it('refuses the body when any documented required field is missing, at any depth', async () => {
      const i = await activatedInstallation(db, keys);
      const paths = requiredPaths(requestSchema('post', path), example('post', path));
      expect(paths.length).toBeGreaterThanOrEqual(3);
      for (const p of paths) {
        const res = await signedPost(i, path, without(example('post', path), p));
        expect([p.join('.'), res.status]).toEqual([p.join('.'), 422]);
        conforms('post', path, res);
      }
    });

    it('refuses a field the document does not list', async () => {
      const i = await activatedInstallation(db, keys);
      const res = await signedPost(i, path, { ...example('post', path), surprise: 1 });
      expect(res.status).toBe(422);
      conforms('post', path, res);
    });

    it('a repeated seq answers 200 in the documented shape without applying counters', async () => {
      const i = await activatedInstallation(db, keys);
      const first = await signedPost(i, path, { version: '1.0.0', seq: 5, errorCount: 3 });
      expect(first.status).toBe(200);
      conforms('post', path, first);
      const repeat = await signedPost(i, path, { version: '1.0.0', seq: 5, errorCount: 9 });
      expect(repeat.status).toBe(200);
      conforms('post', path, repeat);
      const rows = await db.select().from(schema.heartbeat).where(eq(schema.heartbeat.installationId, i.installationId));
      expect(rows.map((r) => r.errorCount)).toEqual([3]);
    });

    it('a seq more than 1,000,000 above the stored one is the documented 422 seq_out_of_range', async () => {
      const i = await activatedInstallation(db, keys);
      await signedPost(i, path, { version: '1.0.0', seq: 5 }).expect(200);
      const res = await signedPost(i, path, { version: '1.0.0', seq: 1_000_006 });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('seq_out_of_range');
      conforms('post', path, res);
    });

    it('carries a non-null target in the documented shape', async () => {
      const i = await activatedInstallation(db, keys);
      await publishChannelTarget(i);
      const res = await signedPost(i, path, { version: '1.0.0' });
      expect(res.status).toBe(200);
      expect(res.body.target).not.toBeNull();
      conforms('post', path, res);
    });
  });

  async function publishChannelTarget(i: ActivatedInstallation) {
    const operator = await seedOperator(db, { email: 'support@example.com', roles: ['support'] });
    const [release] = await db
      .insert(schema.release)
      .values({
        productId: i.seed.productId,
        version: '1.5.0',
        channel: 'stable',
        artifacts: [{ name: 'site-gateway', ref: 'https://example.test/bundle.zip', digest: `sha256:${'a'.repeat(64)}` }],
        protocolMin: 1,
        protocolMax: 3,
        notes: 'Ispravke štampe.',
      })
      .returning();
    await db.insert(schema.releaseTarget).values({ createdBy: operator.id, productId: i.seed.productId, releaseId: release.id, channel: 'stable' });
  }

  describe('GET /v1/releases/target', () => {
    const path = '/v1/releases/target';

    it('answers a null target in the documented shape', async () => {
      const i = await activatedInstallation(db, keys);
      const res = await signedGet(i, path);
      expect(res.status).toBe(200);
      expect(res.body.target).toBeNull();
      conforms('get', path, res);
    });

    it('answers a set target in the documented shape', async () => {
      const i = await activatedInstallation(db, keys);
      await publishChannelTarget(i);
      const res = await signedGet(i, path);
      expect(res.status).toBe(200);
      expect(res.body.target).toMatchObject({ version: '1.5.0' });
      conforms('get', path, res);
    });
  });

  describe('POST /v1/crash-reports', () => {
    const path = '/v1/crash-reports';
    const body = (i: ActivatedInstallation) => ({ ...example('post', path), product: i.seed.productKey });

    it('accepts the documented example, and a resent reportId answers the same id', async () => {
      const i = await activatedInstallation(db, keys);
      const first = await signedPost(i, path, body(i));
      expect(first.status).toBe(202);
      conforms('post', path, first);
      const resent = await signedPost(i, path, body(i));
      expect(resent.status).toBe(202);
      expect(resent.body).toEqual(first.body);
    });

    it('refuses the body when any documented required field is missing', async () => {
      const i = await activatedInstallation(db, keys);
      const paths = requiredPaths(requestSchema('post', path), body(i));
      expect(paths).toHaveLength(4);
      for (const p of paths) {
        const res = await signedPost(i, path, without(body(i), p));
        expect([p.join('.'), res.status]).toEqual([p.join('.'), 422]);
        conforms('post', path, res);
      }
    });

    it('refuses a field the document does not list', async () => {
      const i = await activatedInstallation(db, keys);
      const res = await signedPost(i, path, { ...body(i), surprise: 1 });
      expect(res.status).toBe(422);
      conforms('post', path, res);
    });

    it('refuses a malformed reportId and a context nested deeper than documented, in the documented shape', async () => {
      const i = await activatedInstallation(db, keys);
      const badId = await signedPost(i, path, { ...body(i), reportId: 'not-a-uuid' });
      expect(badId.status).toBe(422);
      conforms('post', path, badId);
      let deep: Json = {};
      for (let n = 0; n < 70; n++) deep = { a: deep };
      const nested = await signedPost(i, path, { ...body(i), context: deep });
      expect(nested.status).toBe(422);
      expect(nested.body.code).toBe('validation_error');
      conforms('post', path, nested);
    });

    it('stores secret-named context values as [redacted]', async () => {
      const i = await activatedInstallation(db, keys);
      await signedPost(i, path, { ...body(i), reportId: undefined, context: { apiKey: 'k', nested: { Cookie: 'c' }, ok: 1 } }).expect(202);
      const [row] = await db.select().from(schema.crashReport);
      expect(row.context).toEqual({ apiKey: '[redacted]', nested: { Cookie: '[redacted]' }, ok: 1 });
    });
  });

  describe('POST /v1/installations/activate', () => {
    const path = '/v1/installations/activate';

    async function pendingCode(): Promise<string> {
      const seed = await seedSubscription(db, { now: new Date() });
      const [inst] = await db.insert(schema.installation).values({ subscriptionId: seed.subscriptionId, kind: 'on_prem', name: 'Lokal', status: 'pending' }).returning();
      const code = 'ABCDE23456';
      await db.insert(schema.activationCode).values({ installationId: inst.id, codeHash: hashCode(code), expiresAt: new Date(Date.now() + 3_600_000) });
      return code;
    }

    it('refuses the body when any documented required field is missing, or a field is not listed', async () => {
      const code = await pendingCode();
      const full = { code, publicKey: generateSigningKeyPair().publicKey };
      const paths = requiredPaths(requestSchema('post', path), full);
      expect(paths).toHaveLength(2);
      for (const p of paths) {
        const res = await http().post(path).send(without(full, p));
        expect([p.join('.'), res.status]).toEqual([p.join('.'), 422]);
        conforms('post', path, res);
      }
      const extra = await http().post(path).send({ ...full, surprise: 1 });
      expect(extra.status).toBe(422);
      conforms('post', path, extra);
    });

    it('activates with the documented fields and answers the documented shape', async () => {
      const code = await pendingCode();
      const res = await http().post(path).send({ code, publicKey: generateSigningKeyPair().publicKey });
      expect(res.status).toBe(200);
      conforms('post', path, res);
    });

    it('answers the documented error for an unknown code', async () => {
      const res = await http().post(path).send({ code: 'ZZZZZ99999', publicKey: generateSigningKeyPair().publicKey });
      expect(res.status).toBe(404);
      conforms('post', path, res);
    });
  });
});
