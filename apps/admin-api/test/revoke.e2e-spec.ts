import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { hashCode, newActivationCode } from '../src/installations/activation-code';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { activatedInstallation, signedRequest } from './installation-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

describe('POST /admin/v1/installations/:id/revoke (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'revoke-keys-e2e-'));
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

  async function operator(role: string) {
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    return { op, token: await loginToken(app, op) };
  }
  // The TOTP must be awaited before the request is built, so this returns a
  // promise that also carries a supertest-like .expect(status).
  function revoke(who: Awaited<ReturnType<typeof operator>>, id: string, body: unknown = { reason: 'Neplaćeno' }, totp = true) {
    const p = (async () => {
      const r = http().post(`/admin/v1/installations/${id}/revoke`).set('Authorization', `Bearer ${who.token}`);
      if (totp) r.set('X-TOTP', await totpFor(who.op.totpSecret));
      return r.send(body as object);
    })();
    return Object.assign(p, {
      expect: async (status: number) => {
        const res = await p;
        expect(res.status).toBe(status);
        return res;
      },
    });
  }
  const audits = () => db.select().from(schema.auditEvent).where(eq(schema.auditEvent.action, 'installation.revoke'));
  const outbox = () => db.select().from(schema.outboxEvent).where(eq(schema.outboxEvent.kind, 'installation.revoked'));
  const statusOf = async (id: string) => (await db.select().from(schema.installation).where(eq(schema.installation.id, id)))[0].status;

  it('revokes an active installation: status, audit with before/after and reason, outbox event', async () => {
    const inst = await activatedInstallation(db, keys);
    const who = await operator('support');
    const res = await revoke(who, inst.installationId, { reason: '  Raskid ugovora  ' }).expect(200);
    expect(res.body).toEqual({ id: inst.installationId, status: 'revoked' });
    expect(await statusOf(inst.installationId)).toBe('revoked');
    const [ev] = await audits();
    expect(ev).toMatchObject({
      actorType: 'operator',
      actorId: who.op.id,
      entityType: 'installation',
      entityId: inst.installationId,
      before: { status: 'active' },
      after: { status: 'revoked', reason: 'Raskid ugovora' },
    });
    const events = await outbox();
    expect(events).toHaveLength(1);
    expect(events[0].payload).toEqual({ installationId: inst.installationId });
  });

  it('after revocation a validly signed GET /v1/license is 403 installation_revoked', async () => {
    const inst = await activatedInstallation(db, keys);
    const send = () => {
      const s = signedRequest(inst, { path: '/v1/license' });
      return http().get(s.path).set(s.headers);
    };
    await send().expect(200);
    await revoke(await operator('owner'), inst.installationId).expect(200);
    const res = await send().expect(403);
    expect(res.body.code).toBe('installation_revoked');
  });

  it('a pending installation can be revoked and its unused activation codes stop working', async () => {
    const inst = await activatedInstallation(db, keys, { installationStatus: 'pending', withLicense: false });
    const code = newActivationCode();
    await db.insert(schema.activationCode).values({
      installationId: inst.installationId,
      codeHash: hashCode(code),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const usedAt = new Date(Date.now() - 60_000);
    const used = newActivationCode();
    await db.insert(schema.activationCode).values({
      installationId: inst.installationId,
      codeHash: hashCode(used),
      expiresAt: new Date(Date.now() + 3_600_000),
      usedAt,
    });

    await revoke(await operator('owner'), inst.installationId).expect(200);
    expect(await statusOf(inst.installationId)).toBe('revoked');
    const [ev] = await audits();
    expect(ev.before).toEqual({ status: 'pending' });

    const rows = await db.select().from(schema.activationCode).where(eq(schema.activationCode.installationId, inst.installationId));
    const unusedRow = rows.find((r) => r.usedAt === null)!;
    expect(unusedRow.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
    // The code that was already used keeps its original expiry (history is not rewritten).
    expect(rows.find((r) => r.usedAt !== null)!.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const res = await http().post('/v1/installations/activate').send({ code, publicKey: inst.publicKey });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('activation_code_used');
  });

  it('a second revoke is 409 already_revoked and writes nothing more', async () => {
    const inst = await activatedInstallation(db, keys);
    const who = await operator('owner');
    await revoke(who, inst.installationId).expect(200);
    const res = await revoke(who, inst.installationId).expect(409);
    expect(res.body.code).toBe('already_revoked');
    expect(await audits()).toHaveLength(1);
    expect(await outbox()).toHaveLength(1);
  });

  it('two parallel revokes: exactly one wins, one audit row, one outbox event', async () => {
    const inst = await activatedInstallation(db, keys);
    const [a, b] = [await operator('owner'), await operator('support')];
    // Codes first, then both requests built in the same tick: supertest starts
    // one ephemeral listener per app and two requests built a tick apart race on it.
    const codes = [await totpFor(a.op.totpSecret), await totpFor(b.op.totpSecret)];
    const post = (who: typeof a, code: string) =>
      http().post('/admin/v1/installations/' + inst.installationId + '/revoke').set('Authorization', 'Bearer ' + who.token).set('X-TOTP', code).send({ reason: 'Paralelno' });
    const results = await Promise.all([post(a, codes[0]), post(b, codes[1])]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await audits()).toHaveLength(1);
    expect(await outbox()).toHaveLength(1);
  });

  it('without a fresh X-TOTP -> 401 totp_required and nothing changes', async () => {
    const inst = await activatedInstallation(db, keys);
    const res = await revoke(await operator('owner'), inst.installationId, { reason: 'x' }, false).expect(401);
    expect(res.body.code).toBe('totp_required');
    expect(await statusOf(inst.installationId)).toBe('active');
    expect(await audits()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);
  });

  it.each(['sales', 'finance', 'readonly'])('role %s -> 403 forbidden, installation untouched, no audit', async (role) => {
    const inst = await activatedInstallation(db, keys);
    const res = await revoke(await operator(role), inst.installationId).expect(403);
    expect(res.body.code).toBe('forbidden');
    expect(await statusOf(inst.installationId)).toBe('active');
    expect(await audits()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);
  });

  it.each(['owner', 'support'])('role %s may revoke', async (role) => {
    const inst = await activatedInstallation(db, keys);
    await revoke(await operator(role), inst.installationId).expect(200);
    expect(await statusOf(inst.installationId)).toBe('revoked');
  });

  it('validates the reason and the id: missing/empty/over-long/unknown field -> 422, bad or unknown id -> 404', async () => {
    const inst = await activatedInstallation(db, keys);
    const who = await operator('owner');
    for (const body of [{}, { reason: '' }, { reason: '   ' }, { reason: 'x'.repeat(501) }, { reason: 5 }]) {
      const res = await revoke(who, inst.installationId, body).expect(422);
      expect(res.body.code).toBe('validation_error');
    }
    expect((await revoke(who, inst.installationId, { reason: 'a', status: 'active' }).expect(422)).body.code).toBe('unknown_field');
    await revoke(who, inst.installationId, { reason: 'x'.repeat(500) }).expect(200);

    expect((await revoke(who, 'not-a-uuid').expect(404)).body.code).toBe('installation_not_found');
    expect((await revoke(who, '00000000-0000-4000-8000-000000000000').expect(404)).body.code).toBe('installation_not_found');
  });

  // Lock-order regression: activation claims the code then the installation,
  // revoke used to lock the installation then the code, so the two could
  // deadlock. Real Postgres, requests built in the same tick, many rounds.
  it('revoke racing activation on the same pending installation: no 500, consistent end state (20 rounds)', async () => {
    let activatedThenRevoked = 0;
    let codeKilled = 0;
    for (let round = 0; round < 20; round++) {
      await resetDb(db);
      await keys.rotate(SYSTEM_ACTOR);
      const inst = await activatedInstallation(db, keys, { installationStatus: 'pending', withLicense: false });
      const code = newActivationCode();
      await db.insert(schema.activationCode).values({
        installationId: inst.installationId,
        codeHash: hashCode(code),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      const who = await operator('owner');
      const totp = await totpFor(who.op.totpSecret);
      const [rev, act] = await Promise.all([
        http()
          .post(`/admin/v1/installations/${inst.installationId}/revoke`)
          .set('Authorization', `Bearer ${who.token}`)
          .set('X-TOTP', totp)
          .send({ reason: 'Trka' }),
        http().post('/v1/installations/activate').send({ code, publicKey: inst.publicKey }),
      ]);
      expect([rev.status, act.status]).not.toContain(500);
      expect(rev.status).toBe(200);
      // Whoever won, the installation ends revoked.
      expect(await statusOf(inst.installationId)).toBe('revoked');
      const licenses = await db.select().from(schema.license).where(eq(schema.license.installationId, inst.installationId));
      if (act.status === 200) {
        activatedThenRevoked++;
        expect(licenses).toHaveLength(1);
      } else {
        codeKilled++;
        expect(act.status).toBe(409);
        expect(['activation_code_used', 'installation_not_pending']).toContain(act.body.code);
        expect(licenses).toHaveLength(0);
      }
    }
    expect(activatedThenRevoked + codeKilled).toBe(20);
  }, 120_000);

  it('revoking one installation leaves another of the same subscription active', async () => {
    const one = await activatedInstallation(db, keys);
    const two = await activatedInstallation(db, keys, { seed: one.seed });
    await revoke(await operator('owner'), one.installationId).expect(200);
    expect(await statusOf(two.installationId)).toBe('active');
  });
});
