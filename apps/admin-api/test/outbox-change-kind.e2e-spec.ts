import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db, Tx } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { issueLicense } from '../src/licenses/license-issuer';
import { Billable, seedBillable, seedIssuedInvoice } from './billing-fixtures';
import { makeKeys, seedInstallation } from './license-fixtures';

// The worker is another package whose tsconfig root is wider than this one (TS6059), so a computed require
// loads the real sweep, as payments.e2e-spec does for the outbox worker.
const { sweepSubscriptionExpiry } = require(join(__dirname, '..', '..', 'admin-worker', 'src', 'jobs', 'subscription-expiry')) as {
  sweepSubscriptionExpiry: (tx: Tx, env: NodeJS.ProcessEnv) => Promise<number>;
};

const DAY = 86_400_000;

// process-outbox.spec.ts proves the worker side (only change 'status' may be answered with a copy) and, by reading
// the source text, that every `change:` literal is in COPY_SKIPPABLE_CHANGES. It cannot see WHERE a literal is
// sent. This spec calls the real services and reads outbox_event.payload from the database, so a 'status' on a
// payment, extension, plan, product or multi-field PATCH is caught: that licence (lease-bound, a copy, at least
// half of its span left) would not get its new revision.
//
// Mutation this spec must fail on (not run locally, CI is the proof): in subscriptions.service.ts patch(),
// set `const statusOnly = true;` (always). Then "status + planId", "status + currentPeriodEnd" and "planId alone"
// receive change 'status' and their rows below fail. The opposite mutation (statusOnly = false) fails the
// suspend, reactivate and cancel rows. Adding `change: 'status'` to the payment extension, the plan edit or the
// product edit fails the payment and product rows.
describe('subscription.changed: which events carry change "status" (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let owner: string;
  let finance: string;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    ({ app, db } = await createTestApp());
    const o = await seedOperator(db, { email: 'owner@example.rs', roles: ['owner'] });
    const f = await seedOperator(db, { email: 'finance@example.rs', roles: ['finance'] });
    owner = await loginToken(app, o);
    finance = await loginToken(app, f);
  });
  afterEach(async () => {
    await app.close();
  });

  const events = async () => (await db.select().from(schema.outboxEvent).orderBy(schema.outboxEvent.seq)).map((e) => [e.kind, e.payload]);
  const patch = (b: Billable, body: object) =>
    http().patch(`/admin/v1/clients/${b.clientId}/subscriptions/${b.subscriptionId}`).set('Authorization', `Bearer ${owner}`).send(body);
  // What an operator's form would have loaded: a PATCH that moves the end, the plan or the status must carry it.
  async function seen(b: Billable): Promise<{ expectedPeriodEnd: string; expectedPlanId: string; expectedStatus: string }> {
    const { rows } = await db.execute<{ e: string; p: string; s: string }>(
      sql`SELECT to_char(current_period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS e, plan_id AS p, status AS s FROM subscription WHERE id = ${b.subscriptionId}`,
    );
    return { expectedPeriodEnd: rows[0].e, expectedPlanId: rows[0].p, expectedStatus: rows[0].s };
  }
  async function otherPlan(b: Billable): Promise<string> {
    const { rows } = await db.execute<{ id: string }>(
      sql`INSERT INTO plan (product_id, name, price_minor, currency, period) VALUES (${b.productId}, 'Pro', 2000000, 'RSD', 'month') RETURNING id`,
    );
    return rows[0].id;
  }

  // seedBillable has no catalogue: add one module and one limit type of the product, then give the plan that module / limit.
  async function catalogue(b: Billable): Promise<string> {
    const { rows } = await db.execute<{ key: string }>(sql`SELECT key FROM product WHERE id = ${b.productId}`);
    const moduleKey = `${rows[0].key}.reports`;
    await db.execute(sql`INSERT INTO product_module (product_id, key, name, remote_toggle) VALUES (${b.productId}, ${moduleKey}, 'Reports', true)`);
    await db.execute(sql`INSERT INTO product_limit_type (product_id, key, name, unit) VALUES (${b.productId}, 'rooms', 'Rooms', 'rooms')`);
    await db.delete(schema.outboxEvent);
    return moduleKey;
  }
  async function editPlan(b: Billable, what: 'modules' | 'limits'): Promise<void> {
    const moduleKey = await catalogue(b);
    const body = what === 'modules' ? { modules: [moduleKey] } : { limits: { rooms: 5 } };
    await http().patch(`/admin/v1/products/${b.productId}/plans/${b.planId}`).set('Authorization', `Bearer ${owner}`).send(body).expect(200);
  }

  const plain = (b: Billable) => [['subscription.changed', { subscriptionId: b.subscriptionId }]];
  const status = (b: Billable) => [['subscription.changed', { subscriptionId: b.subscriptionId, change: 'status' }]];

  type Row = [string, NonNullable<Parameters<typeof seedBillable>[1]>, (b: Billable) => Promise<unknown>, (b: Billable) => unknown[]];
  const rows: Row[] = [
    ['suspend (status only)', {}, async (b) => patch(b, { status: 'suspended', reason: 'Neplaćeno', expectedStatus: (await seen(b)).expectedStatus }).expect(200), status],
    ['reactivate (status only)', { status: 'suspended' }, async (b) => patch(b, { status: 'active', expectedStatus: (await seen(b)).expectedStatus }).expect(200), status],
    ['cancel (status only)', {}, async (b) => patch(b, { status: 'cancelled', reason: 'Klijent otkazao', expectedStatus: (await seen(b)).expectedStatus }).expect(200), status],
    ['status + planId in one PATCH', {}, async (b) => patch(b, { status: 'suspended', reason: 'Neplaćeno', planId: await otherPlan(b), ...(await seen(b)) }).expect(200), plain],
    [
      'status + currentPeriodEnd in one PATCH',
      {},
      async (b) => patch(b, { status: 'past_due', currentPeriodEnd: new Date(Date.now() + 60 * DAY).toISOString(), ...(await seen(b)) }).expect(200),
      plain,
    ],
    ['planId alone', {}, async (b) => patch(b, { planId: await otherPlan(b), ...(await seen(b)) }).expect(200), plain],
    [
      'currentPeriodEnd alone',
      {},
      async (b) => patch(b, { currentPeriodEnd: new Date(Date.now() + 60 * DAY).toISOString(), ...(await seen(b)) }).expect(200),
      plain,
    ],
    ['product lease/grace edit', {}, async (b) => http().patch(`/admin/v1/products/${b.productId}`).set('Authorization', `Bearer ${owner}`).send({ graceDays: 10 }).expect(200), plain],
    ['PATCH extraModules alone', {}, async (b) => patch(b, { extraModules: [await catalogue(b)] }).expect(200), plain],
    ['PATCH limitOverrides alone', {}, async (b) => { await catalogue(b); await patch(b, { limitOverrides: { rooms: 7 } }).expect(200); }, plain],
    ['plan module edit', {}, async (b) => editPlan(b, 'modules'), plain],
    ['plan limit edit', {}, async (b) => editPlan(b, 'limits'), plain],
    [
      'payment that extends the period',
      { status: 'past_due', periodEnd: new Date(Date.now() - 3 * DAY) },
      async (b) => {
        const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 120_000 });
        const today = (await db.execute<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).rows[0].d;
        await http()
          .post('/admin/v1/payments')
          .set('Authorization', `Bearer ${finance}`)
          .send({ clientId: b.clientId, amountMinor: 120_000, currency: 'RSD', receivedOn: today, allocations: [{ invoiceId: inv.invoiceId, amountMinor: 120_000 }] })
          .expect(201);
      },
      plain,
    ],
    [
      'expiry sweep (active, period ran out -> past_due)',
      { periodEnd: new Date(Date.now() - DAY) },
      async () => db.transaction((tx) => sweepSubscriptionExpiry(tx, process.env)),
      status,
    ],
  ];

  it.each(rows)('%s', async (_label, seedOpts, act, expected) => {
    const b = await seedBillable(db, seedOpts);
    await db.delete(schema.outboxEvent); // fixtures may not write one; the act under test must write exactly the rows below
    await act(b);
    const got = await events();
    expect(got).toHaveLength(1); // not vacuous: the act wrote exactly one event, and it is compared in full below
    expect(got).toEqual(expected(b));
  });

  // keys.rotate() writes no outbox event (no enqueueOutbox in KeysService.rotate: only revoke() enqueues, for the
  // licences the dropped key signed), so there is no rotation row; a rotation announces nothing to pin.
  // Revoking a dropped key re-issues every licence it signed; that event must not be skippable as a copy.
  it('key revoke announces the affected subscription without change', async () => {
    const { keys, cleanup } = await makeKeys(db);
    try {
      const actor = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
      const b = await seedBillable(db);
      const a = await keys.rotate(actor);
      const installationId = await seedInstallation(db, b.subscriptionId);
      await db.transaction((tx) => issueLicense(tx, installationId, keys)); // signed by key a
      await keys.rotate(actor);
      await db.delete(schema.outboxEvent);
      await keys.revoke(actor, a.newKeyId);
      const got = await events();
      expect(got).toHaveLength(1); // the loop over affected subscriptions must not be empty
      expect(got).toEqual(plain(b));
    } finally {
      await cleanup();
    }
  });
});
