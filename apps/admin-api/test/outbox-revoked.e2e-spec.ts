import { INestApplication } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Db, Tx } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedSubscription } from './license-fixtures';
import { activatedInstallation } from './installation-fixtures';

// The worker is another package whose tsconfig root is wider than this one (TS6059), so it is
// required by a computed path, as payments.e2e-spec.ts does. issueForOutbox is the production binding.
const { processOutboxBatch, issueForOutbox } = require(join(__dirname, '..', '..', 'admin-worker', 'src', 'process-outbox')) as {
  processOutboxBatch: (db: Db, issue: (tx: Tx, id: string, skipIfCopy?: boolean) => Promise<unknown>, limit?: number) => Promise<{ processed: number; failed: number }>;
  issueForOutbox: (keys: KeysService) => (tx: Tx, id: string, skipIfCopy?: boolean) => Promise<unknown>;
};

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

// Neighbours prove the pieces: revoke.e2e-spec writes the installation.revoked row, process-outbox.spec
// proves the worker with a mocked issuer (and the revoke-during-batch race), license-cause-chain.e2e-spec
// proves a revoked installation stays refused over HTTP. Not proven until here: the real revoke endpoint,
// then the real worker with the production issuer, then later status changes of the same subscription.
describe('outbox: installation.revoked and a later subscription change (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'outbox-revoked-keys-e2e-'));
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
  const revisionsOf = async (id: string) =>
    (await db.select().from(schema.license).where(eq(schema.license.installationId, id)).orderBy(schema.license.revision)).map((r) => r.revision);
  const events = () => db.select().from(schema.outboxEvent).orderBy(asc(schema.outboxEvent.seq));

  it('revoke -> worker: the event ends done with no licence; suspend and reactivate afterwards never touch the revoked installation, the live sibling is renewed, nothing fails', async () => {
    const sd = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: 30 });
    const revokedInst = await activatedInstallation(db, keys, { seed: sd });
    const liveInst = await activatedInstallation(db, keys, { seed: sd });
    const owner = await operator('owner');
    const sales = await operator('sales');
    const worker = () => processOutboxBatch(db, issueForOutbox(keys));
    const patchStatus = (status: string, seen: string) =>
      http()
        .patch(`/admin/v1/clients/${sd.clientId}/subscriptions/${sd.subscriptionId}`)
        .set('Authorization', `Bearer ${sales.token}`)
        .send({ status, reason: 'test', expectedStatus: seen });

    // 1. The endpoint writes exactly one installation.revoked event, still pending.
    await http()
      .post(`/admin/v1/installations/${revokedInst.installationId}/revoke`)
      .set('Authorization', `Bearer ${owner.token}`)
      .set('X-TOTP', await totpFor(owner.op.totpSecret))
      .send({ reason: 'Neplaćeno' })
      .expect(200);
    const [revokedEvent, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(revokedEvent).toMatchObject({ kind: 'installation.revoked', payload: { installationId: revokedInst.installationId }, attempts: 0, processedAt: null });

    // 2. The worker takes it to a terminal done state without issuing anything.
    expect(await worker()).toEqual({ processed: 1, failed: 0 });
    expect((await events())[0]).toMatchObject({ attempts: 0, lastError: null });
    expect((await events())[0].processedAt).not.toBeNull();
    expect(await revisionsOf(revokedInst.installationId)).toEqual([1]);
    expect(await revisionsOf(liveInst.installationId)).toEqual([1]);

    // 3. Suspend: the event is processed, the live sibling gets revision 2, the revoked one gets nothing.
    await patchStatus('suspended', 'active').expect(200);
    expect(await worker()).toEqual({ processed: 1, failed: 0 });
    expect(await revisionsOf(liveInst.installationId)).toEqual([1, 2]);
    expect(await revisionsOf(revokedInst.installationId)).toEqual([1]);

    // 4. Reactivate: same again.
    await patchStatus('active', 'suspended').expect(200);
    expect(await worker()).toEqual({ processed: 1, failed: 0 });
    expect(await revisionsOf(liveInst.installationId)).toEqual([1, 2, 3]);
    expect(await revisionsOf(revokedInst.installationId)).toEqual([1]);

    // Every event is done, none was retried, none carries an error; the queue is empty.
    const all = await events();
    expect(all.map((e) => e.kind)).toEqual(['installation.revoked', 'subscription.changed', 'subscription.changed']);
    for (const e of all) expect(e).toMatchObject({ attempts: 0, lastError: null, lastAttemptAt: null });
    expect(all.every((e) => e.processedAt !== null)).toBe(true);
    expect(await worker()).toEqual({ processed: 0, failed: 0 });
  });
});
