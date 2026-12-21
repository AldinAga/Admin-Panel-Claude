import { Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { EMPTY_MEMORY, evaluateLicense } from '@platform/licensing';
import { DomainError } from '../../admin-api/src/common/errors';
import type { Db, Tx } from '../../admin-api/src/db/database.module';
import * as schema from '../../admin-api/src/db/schema';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COPY_FIELDS, issueLicense } from '../../admin-api/src/licenses/license-issuer';
import { enqueueOutbox } from '../../admin-api/src/licenses/outbox';
import type { KeysService } from '../../admin-api/src/keys/keys.service';
import { resetDb, setupTestDb } from '../../admin-api/test/db-harness';
import { makeKeys, publishedKeySet, seedInstallation, seedSubscription } from '../../admin-api/test/license-fixtures';
import { IssueFn, issueForOutbox, processOutboxBatch, warnStuckEvents } from './process-outbox';
import { BATCH_SIZE, tick } from './tick';

const actor = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('processOutboxBatch', () => {
  let pool: Pool;
  let db: Db;
  let keys: KeysService;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    // The worker logs every failure on purpose; keep the test output readable.
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
    const made = await makeKeys(db);
    keys = made.keys;
    cleanup = made.cleanup;
    await keys.rotate(actor);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanup();
  });

  const realIssue: IssueFn = (tx, id) => issueLicense(tx, id, keys);
  const events = () => db.select().from(schema.outboxEvent).orderBy(schema.outboxEvent.seq);
  const licenses = () => db.select().from(schema.license);
  const withTx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const changed = (subscriptionId: string) => db.transaction((tx) => enqueueOutbox(tx, 'subscription.changed', { subscriptionId }));

  async function subscriptionWith(statuses: string[], opts: { periodEndInDays?: number } = {}) {
    const seed = await seedSubscription(db, { now: new Date(), ...opts });
    const ids: string[] = [];
    for (const s of statuses) ids.push(await seedInstallation(db, seed.subscriptionId, s));
    return { seed, ids };
  }

  it('reissues a licence for every ACTIVE installation of the subscription, and only those', async () => {
    const { seed, ids } = await subscriptionWith(['active', 'active', 'revoked', 'pending']);
    await changed(seed.subscriptionId);

    const result = await processOutboxBatch(db, realIssue);

    expect(result).toEqual({ processed: 1, failed: 0 });
    const rows = await licenses();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.installationId).sort()).toEqual([ids[0], ids[1]].sort());
    const [ev] = await events();
    expect(ev.processedAt).not.toBeNull();
    expect(ev.lastError).toBeNull();
  });

  // The production binding (main.ts uses the same function).
  const prodIssue = () => issueForOutbox(keys);

  it('does not duplicate a latest revision that already says what the new one would (two limits, jsonb key order)', async () => {
    const { seed, ids } = await subscriptionWith(['active']);
    await withTx((tx) => issueLicense(tx, ids[0], keys));
    await changed(seed.subscriptionId);
    await withTx((tx) => issueLicense(tx, ids[0], keys)); // what a GET issues after the change

    expect(await processOutboxBatch(db, prodIssue())).toEqual({ processed: 1, failed: 0 });
    const rows = await licenses();
    expect(rows).toHaveLength(2);
    expect(Object.keys((rows[0].payload as { limits: object }).limits).length).toBeGreaterThan(1);
  });

  it('issues when the identical latest revision predates the event (a paid extension of a lease-bound licence)', async () => {
    const { seed, ids } = await subscriptionWith(['active']);
    await withTx((tx) => issueLicense(tx, ids[0], keys));
    await changed(seed.subscriptionId);
    expect(await processOutboxBatch(db, prodIssue())).toEqual({ processed: 1, failed: 0 });
    expect(await licenses()).toHaveLength(2);
  });

  // Each of these changes something the latest revision does not carry yet: the worker must issue.
  // Mutations that each of these rows kills: dropping modules / limits from COPY_FIELDS, making the term
  // clause always true, dropping the half-span rule, dropping the key or grace check. The event's own
  // test above ("predates the event") kills dropping the clock condition.
  const DAY_MS = 86_400_000;
  type Seeded = Awaited<ReturnType<typeof seedSubscription>>;
  const rows: Array<[string, { periodEndInDays?: number }, (s: Seeded, installationId: string) => Promise<unknown>]> = [
    ['status', {}, (s) => db.update(schema.subscription).set({ status: 'past_due' }).where(eq(schema.subscription.id, s.subscriptionId))],
    ['grace days', {}, (s) => db.update(schema.product).set({ graceDays: 20 }).where(eq(schema.product.id, s.productId))],
    ['expiry mode', {}, (s) => db.update(schema.product).set({ defaultExpiryMode: 'safe_mode' }).where(eq(schema.product.id, s.productId))],
    ['signing key', {}, async () => { await keys.rotate(actor); }],
    ['plan modules', {}, (s) => db.update(schema.plan).set({ modules: [] }).where(eq(schema.plan.id, s.planId))],
    ['limit overrides', {}, (s) => db.update(schema.subscription).set({ limitOverrides: { sms: 5 } }).where(eq(schema.subscription.id, s.subscriptionId))],
    ['lease days', {}, (s) => db.update(schema.product).set({ leaseDays: 60 }).where(eq(schema.product.id, s.productId))],
    // A period-bound licence (period 10 days, lease 30): a payment that extends the period needs a new end.
    ['period end of a period-bound licence', { periodEndInDays: 10 }, (s) => db.update(schema.subscription).set({ currentPeriodEnd: new Date(Date.now() + 15 * DAY_MS) }).where(eq(schema.subscription.id, s.subscriptionId))],
    // Same content, same span, but the lease ran out while the installation was offline: renewed, not returned.
    ['lease that has run out', {}, async (_s, installationId) => {
      const vu = new Date(Date.now() - 10 * DAY_MS).toISOString();
      const gu = new Date(Date.now() - 3 * DAY_MS).toISOString();
      const ia = new Date(Date.now() - 40 * DAY_MS).toISOString();
      await db.execute(sql`UPDATE license SET issued_at = ${ia}::timestamptz, valid_until = ${vu}::timestamptz,
        envelope = jsonb_set(jsonb_set(envelope, '{payload,valid_until}', to_jsonb(${vu}::text)), '{payload,grace_until}', to_jsonb(${gu}::text))
        WHERE installation_id = ${installationId}`);
      // The event is older still, so only the half-span rule (not the clock) can reject the copy.
      await db.execute(sql`UPDATE outbox_event SET created_at = now() - interval '50 days'`);
    }],
  ];
  it.each(rows)('still issues when the %s changed since the latest revision', async (_label, seedOpts, mutate) => {
    const { seed, ids } = await subscriptionWith(['active'], seedOpts);
    // The revision is issued AFTER the event (as a GET would) but with the old state, so only the content
    // comparison can tell it is stale once the change below lands.
    await changed(seed.subscriptionId);
    await withTx((tx) => issueLicense(tx, ids[0], keys));
    await mutate(seed, ids[0]);

    expect(await processOutboxBatch(db, prodIssue())).toEqual({ processed: 1, failed: 0 });
    expect(await licenses()).toHaveLength(2);
  });

  it('does not duplicate a period-bound licence whose period did not change', async () => {
    const { seed, ids } = await subscriptionWith(['active'], { periodEndInDays: 10 });
    await withTx((tx) => issueLicense(tx, ids[0], keys));
    await changed(seed.subscriptionId);
    await withTx((tx) => issueLicense(tx, ids[0], keys));
    expect(await processOutboxBatch(db, prodIssue())).toEqual({ processed: 1, failed: 0 });
    expect(await licenses()).toHaveLength(2);
  });

  it('every payload field is either compared by skipIfCopy or deliberately left out', async () => {
    const { ids } = await subscriptionWith(['active']);
    const { envelope } = await withTx((tx) => issueLicense(tx, ids[0], keys));
    const term = ['license_id', 'revision', 'issued_at', 'valid_until', 'grace_until'];
    expect(Object.keys(envelope.payload).sort()).toEqual([...COPY_FIELDS, ...term].sort());
  });

  it('main.ts wires the worker through issueForOutbox, not a bare issueLicense', () => {
    const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');
    expect(main).toContain('issueForOutbox(keys)');
    expect(main).not.toMatch(/issueLicense\s*\(/);
  });

  // docs/license-state-matrix.md, outbox row: the worker renews the licence of
  // every ACTIVE installation whatever the subscription's state is. The only thing it
  // does not issue is an exact copy of the latest revision (skipIfCopy); the status and
  // dates a licence carries are what lock the product.
  it.each([
    ['running period', 'active', 30, 'VALID'],
    ['inside grace', 'past_due', -3, 'GRACE'],
    ['past grace', 'past_due', -10, 'EXPIRED'],
    ['running period', 'suspended', 30, 'EXPIRED'],
    ['running period', 'cancelled', 30, 'EXPIRED'],
  ] as const)('a subscription.changed event for a %s / %s subscription (period end %d days) still issues a licence; a verifier rates it %s', async (_label, status, days, verdict) => {
    const seed = await seedSubscription(db, { now: new Date(), status, periodEndInDays: days });
    const inst = await seedInstallation(db, seed.subscriptionId);
    await changed(seed.subscriptionId);

    expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 1, failed: 0 });

    const [row] = await licenses();
    expect(row.installationId).toBe(inst);
    expect((row.payload as { subscription_status: string }).subscription_status).toBe(status);
    const ev = evaluateLicense({ envelope: row.envelope, installationId: inst, keySet: await publishedKeySet(db), memory: EMPTY_MEMORY, now: new Date() });
    expect(ev.state).toBe(verdict);
  });

  // An installation can be revoked between the worker's SELECT of active ones
  // and its lock in issueLicense. That is a normal race, not a failure of the
  // event: failing it would roll back the licences of the OTHER installations.
  it('skips an installation that stopped being active at lock time and still renews the others', async () => {
    const { seed, ids } = await subscriptionWith(['active', 'active', 'active']);
    const [first, second, third] = [...ids].sort();
    await changed(seed.subscriptionId);
    const issue: IssueFn = async (tx, id) => {
      // Revoked by an operator after the worker listed it, before it is locked.
      if (id === second) await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, second));
      return realIssue(tx, id);
    };

    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 1, failed: 0 });

    const rows = await licenses();
    expect(rows.map((r) => r.installationId).sort()).toEqual([first, third]);
    const [ev] = await events();
    expect(ev.processedAt).not.toBeNull();
    expect(ev.attempts).toBe(0);
    expect(ev.lastError).toBeNull();
  });

  it('only installation_not_active is skipped: any other error still fails the event and rolls back its licences', async () => {
    const { seed, ids } = await subscriptionWith(['active', 'active']);
    const sorted = [...ids].sort();
    await changed(seed.subscriptionId);
    const issue: IssueFn = async (tx, id) => {
      if (id === sorted[1]) throw new DomainError('no_signing_key', 'Nema ključa.', 503);
      return realIssue(tx, id);
    };

    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 0, failed: 1 });

    expect(await licenses()).toHaveLength(0);
    const [ev] = await events();
    expect(ev).toMatchObject({ attempts: 1, processedAt: null });
    expect(ev.lastError).toContain('Nema ključa');
  });

  it('issues a higher revision that verifies after rights changed', async () => {
    const { seed, ids } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await processOutboxBatch(db, realIssue);
    await db
      .update(schema.subscription)
      .set({ removedModules: ['kds'], limitOverrides: { sms: 5 } })
      .where(eq(schema.subscription.id, seed.subscriptionId));
    await changed(seed.subscriptionId);

    await processOutboxBatch(db, realIssue);

    const [latest] = (await licenses()).filter((l) => l.revision === 2);
    const ev = evaluateLicense({
      envelope: latest.envelope,
      installationId: ids[0],
      keySet: await publishedKeySet(db),
      memory: EMPTY_MEMORY,
      now: new Date(),
    });
    expect(ev.state).toBe('VALID');
    expect(latest.payload).toMatchObject({ modules: ['pos'], limits: { installations: 1, sms: 5 } });
  });

  it('marks installation.revoked processed without issuing', async () => {
    const { ids } = await subscriptionWith(['revoked']);
    await db.transaction((tx) => enqueueOutbox(tx, 'installation.revoked', { installationId: ids[0] }));
    const issue = jest.fn<ReturnType<IssueFn>, Parameters<IssueFn>>();

    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 1, failed: 0 });

    expect(issue).not.toHaveBeenCalled();
    expect((await events())[0].processedAt).not.toBeNull();
  });

  it('a throwing issue records the attempt and error and leaves the event unprocessed', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);

    const result = await processOutboxBatch(db, async () => {
      throw new Error('boom');
    });

    expect(result).toEqual({ processed: 0, failed: 1 });
    const [ev] = await events();
    expect(ev).toMatchObject({ attempts: 1, processedAt: null });
    expect(ev.lastError).toContain('boom');
    expect(ev.lastError).not.toMatch(/^gave_up:/);
  });

  it('a database failure is recorded in last_error by SQLSTATE and constraint, never with the statement parameters', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await db.insert(schema.client).values({ name: 'Poverljivo ime klijenta' });
    // A real driver failure wrapped by drizzle: the licence number is already taken.
    const issue: IssueFn = async (tx) => {
      await tx.insert(schema.product).values({ key: 'dupli_kljuc', name: 'a' });
      await tx.insert(schema.product).values({ key: 'dupli_kljuc', name: 'Poverljivo ime klijenta' });
      throw new Error('unreachable');
    };

    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 0, failed: 1 });

    const [ev] = await events();
    expect(ev.lastError).toContain('23505');
    expect(ev.lastError).toContain('product_key_key');
    expect(ev.lastError).not.toContain('Poverljivo');
    expect(ev.lastError).not.toContain('params');
  });

  it('a failing event does not stop the others, and rolls back its own partial licences', async () => {
    const bad = await subscriptionWith(['active', 'active']);
    const good = await subscriptionWith(['active']);
    await changed(bad.seed.subscriptionId);
    await changed(good.seed.subscriptionId);
    let calls = 0;
    const issue: IssueFn = async (tx: Tx, id) => {
      // The bad subscription's events come first (seq order): its second
      // installation fails after the first already got a licence.
      if (bad.ids.includes(id) && ++calls === 2) throw new Error('second one fails');
      return realIssue(tx, id);
    };

    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 1, failed: 1 });

    const rows = await licenses();
    expect(rows.map((r) => r.installationId)).toEqual(good.ids);
    const [first, second] = await events();
    expect(first).toMatchObject({ attempts: 1, processedAt: null });
    expect(second.processedAt).not.toBeNull();
  });

  // Ruling R17: the outbox never gives up. A downgrade or revocation that is
  // dropped after ~17 minutes of trouble is a licence that never arrives.
  it('the 10th failure keeps counting and updating last_error: no gave_up, and the event is retried after its backoff', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await db.update(schema.outboxEvent).set({ attempts: 9 });
    const issue = jest.fn<ReturnType<IssueFn>, Parameters<IssueFn>>().mockRejectedValue(new Error('still broken'));

    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 0, failed: 1 });

    const [ev] = await events();
    expect(ev.attempts).toBe(10);
    expect(ev.processedAt).toBeNull();
    expect(ev.lastError).toContain('still broken');
    expect(ev.lastError).not.toMatch(/^gave_up:/);

    // Past its backoff the event is selected again and keeps being counted.
    await db.execute(sql`UPDATE outbox_event SET last_attempt_at = now() - interval '1 hour'`);
    issue.mockClear().mockRejectedValue(new Error('different failure'));
    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 0, failed: 1 });
    expect(issue).toHaveBeenCalledTimes(1);
    const [again] = await events();
    expect(again.attempts).toBe(11);
    expect(again.lastError).toContain('different failure');
  });

  // The stuck-outbox alarm (alerts.ts) only notifies. If the worker ever stopped at the alarm threshold,
  // a suspended subscription could keep a VALID licence for good.
  it.each([10, 25, 100])('R17: an event at %d attempts is still picked up once its backoff has passed, and completes', async (attempts) => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await db.update(schema.outboxEvent).set({ attempts, lastError: 'old failure' });
    await db.execute(sql`UPDATE outbox_event SET last_attempt_at = now() - interval '3601 seconds'`);
    expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 1, failed: 0 });
    expect((await events())[0].processedAt).not.toBeNull();
  });

  it('an event at 12 attempts is retried once its 3600 s backoff has passed, and then completes', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await db.update(schema.outboxEvent).set({ attempts: 12, lastError: 'old failure' });
    await db.execute(sql`UPDATE outbox_event SET last_attempt_at = now() - interval '3000 seconds'`);
    expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 0, failed: 0 });
    await db.execute(sql`UPDATE outbox_event SET last_attempt_at = now() - interval '3601 seconds'`);
    expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 1, failed: 0 });
    const [ev] = await events();
    expect(ev.processedAt).not.toBeNull();
    expect(ev.lastError).toBeNull();
    expect(await licenses()).toHaveLength(1);
  });

  it('an absurd attempt count (5000) does not overflow the backoff arithmetic', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await db.update(schema.outboxEvent).set({ attempts: 5000 });
    await db.execute(sql`UPDATE outbox_event SET last_attempt_at = now() - interval '3601 seconds'`);
    expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 1, failed: 0 });
  });

  describe('warnStuckEvents', () => {
    it('counts unprocessed events at 10 or more attempts, warns with that count, and stays quiet at zero', async () => {
      const { seed } = await subscriptionWith(['active']);
      for (let i = 0; i < 3; i++) await changed(seed.subscriptionId);
      const [e1, e2, e3] = await events();
      await db.update(schema.outboxEvent).set({ attempts: 10 }).where(eq(schema.outboxEvent.id, e1.id));
      await db.update(schema.outboxEvent).set({ attempts: 25 }).where(eq(schema.outboxEvent.id, e2.id));
      await db.update(schema.outboxEvent).set({ attempts: 9 }).where(eq(schema.outboxEvent.id, e3.id));
      const warn = jest.fn();

      expect(await warnStuckEvents(db, { warn })).toBe(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/2 .*10/);

      // A processed event is not stuck any more.
      await db.update(schema.outboxEvent).set({ processedAt: sql`now()` });
      warn.mockClear();
      expect(await warnStuckEvents(db, { warn })).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('an event at 9 attempts is still tried', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await db.update(schema.outboxEvent).set({ attempts: 9 });
    expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 1, failed: 0 });
  });

  it('two parallel batches over the same event issue only once (SKIP LOCKED)', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    let calls = 0;
    const slow: IssueFn = async (tx, id) => {
      calls++;
      await sleep(300); // keep the row lock long enough for the other batch to arrive
      return realIssue(tx, id);
    };

    // Without SKIP LOCKED the second batch would WAIT for the first and only
    // then find the event processed (the single call would still look right),
    // so also require that it returned while the first was still working.
    const finished: string[] = [];
    const [a, b] = await Promise.all([
      processOutboxBatch(db, slow).then((r) => (finished.push('first'), r)),
      (async () => {
        await sleep(100);
        const r = await processOutboxBatch(db, slow);
        finished.push('second');
        return r;
      })(),
    ]);

    expect(finished).toEqual(['second', 'first']);
    expect(calls).toBe(1);
    expect(a.processed + b.processed).toBe(1);
    expect(await licenses()).toHaveLength(1);
  });

  it('honours the batch limit and takes events in seq order', async () => {
    const one = await subscriptionWith(['active']);
    const two = await subscriptionWith(['active']);
    await changed(one.seed.subscriptionId);
    await changed(two.seed.subscriptionId);

    expect(await processOutboxBatch(db, realIssue, 1)).toEqual({ processed: 1, failed: 0 });

    const rows = await licenses();
    expect(rows.map((r) => r.installationId)).toEqual(one.ids);
  });

  describe('backoff', () => {
    const failing: IssueFn = async () => {
      throw new Error('still broken');
    };
    const setAge = (seconds: number) =>
      db.execute(sql`UPDATE outbox_event SET last_attempt_at = now() - ${seconds} * interval '1 second'`);

    it('60 failing events polled back to back keep attempts <= 2 and none gives up', async () => {
      const { seed } = await subscriptionWith(['active']);
      for (let i = 0; i < 60; i++) await changed(seed.subscriptionId);

      // What the loop does with no sleeping at all between iterations.
      for (let i = 0; i < 5; i++) {
        const r = await tick(db, failing, BATCH_SIZE, new Map(), process.env, []);
        expect(r.again).toBe(false);
      }

      const rows = await events();
      expect(rows).toHaveLength(60);
      expect(Math.max(...rows.map((r) => r.attempts))).toBeLessThanOrEqual(2);
      expect(rows.every((r) => r.attempts >= 1 && !(r.lastError ?? '').startsWith('gave_up:'))).toBe(true);
      expect(rows.every((r) => r.lastAttemptAt !== null)).toBe(true);
    });

    it('becomes eligible again only after min(2^attempts, 3600) seconds', async () => {
      const { seed } = await subscriptionWith(['active']);
      await changed(seed.subscriptionId);
      await processOutboxBatch(db, failing); // attempts = 1 -> backoff 2 s

      await setAge(1);
      expect(await processOutboxBatch(db, failing)).toEqual({ processed: 0, failed: 0 });
      await setAge(3);
      expect(await processOutboxBatch(db, failing)).toEqual({ processed: 0, failed: 1 });
      expect((await events())[0].attempts).toBe(2); // backoff now 4 s
      await setAge(3);
      expect(await processOutboxBatch(db, failing)).toEqual({ processed: 0, failed: 0 });
      await setAge(5);
      expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 1, failed: 0 });
    });

    it('waits 512 s after the ninth failure', async () => {
      const { seed } = await subscriptionWith(['active']);
      await changed(seed.subscriptionId);
      await db.update(schema.outboxEvent).set({ attempts: 9 });
      await setAge(500);
      expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 0, failed: 0 });
      await setAge(600);
      expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 1, failed: 0 });
    });

    it('tick asks for an immediate re-poll only for a full batch with no failures', async () => {
      const a = await subscriptionWith(['active']);
      await changed(a.seed.subscriptionId);
      await changed(a.seed.subscriptionId);
      await changed(a.seed.subscriptionId);
      expect((await tick(db, realIssue, 2, new Map(), process.env, [])).again).toBe(true);
      expect((await tick(db, realIssue, 2, new Map(), process.env, [])).again).toBe(false); // one left: not full
    });
  });
});
