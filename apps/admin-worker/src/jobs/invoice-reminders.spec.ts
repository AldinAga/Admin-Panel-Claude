import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Providers } from '../../../admin-api/src/billing/providers/providers';
import type { Db } from '../../../admin-api/src/db/database.module';
import { seedBillable, seedIssuedInvoice } from '../../../admin-api/test/billing-fixtures';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { withTransaction } from '../../../admin-api/src/db/database.module';
import { Job, runDueJobs } from '../jobs';
import { sweepInvoiceReminders } from './invoice-reminders';

describe('invoice-reminders job', () => {
  let pool: Pool;
  let db: Db;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const run = async (providers?: Providers) => {
    const job: Job = { name: 'invoice-reminders', everyMs: 0, run: (tx, env) => sweepInvoiceReminders(tx, env, providers) };
    return (await runDueJobs(db, [job], new Map(), {}))['invoice-reminders'];
  };
  const notices = async (id: string) =>
    (await db.execute<{ error: string | null }>(sql`SELECT error FROM invoice_notice WHERE invoice_id = ${id} ORDER BY day`)).rows;
  // Moves every notice of the invoice back in time, so the next run sees an older reminder.
  const ageNotices = (id: string, days: number) =>
    db.execute(sql`UPDATE invoice_notice SET day = day - ${days}::int WHERE invoice_id = ${id}`);

  async function overdue(opts: { email?: string | null; status?: 'issued' | 'paid'; dueDate?: string } = {}) {
    const b = await seedBillable(db, { email: opts.email });
    const inv = await seedIssuedInvoice(db, {
      subscriptionId: b.subscriptionId,
      totalMinor: 100_000,
      status: opts.status,
      dueDate: opts.dueDate ?? '2020-01-01',
    });
    return inv.invoiceId;
  }

  it('with the Noop mailer an attempt is not recorded, so a week of Noop does not use up the cap', async () => {
    const id = await overdue();
    for (let i = 0; i < 5; i++) {
      expect(await run()).toBe(1);
      expect(await notices(id)).toEqual([]);
      await ageNotices(id, 1);
    }
    // The mailer is configured: the invoice is still reminded.
    const { providers, sent } = working();
    expect(await run(providers)).toBe(1);
    expect(sent).toHaveLength(1);
    expect(await notices(id)).toEqual([{ error: null }]);
  });

  it('a reminder in outcome_unknown holds the 7-day gap but is not one of the 3', async () => {
    const id = await overdue();
    await run(working().providers);
    await db.execute(sql`UPDATE invoice_notice SET error = 'outcome_unknown' WHERE invoice_id = ${id}`);
    await ageNotices(id, 1);
    expect(await run(working().providers)).toBe(0);
    await ageNotices(id, 6); // 7 days ago
    expect(await run(working().providers)).toBe(1);
    // Three unknown outcomes never close the invoice for good.
    await db.execute(sql`UPDATE invoice_notice SET error = 'outcome_unknown'`);
    await ageNotices(id, 8);
    expect(await run(working().providers)).toBe(1);
  });

  // NULL is "sent" in both the old and the new code, so no migration may rewrite it: the cap of 3 must hold
  // for rows that already exist (a rewrite to outcome_unknown would give an invoice up to 3 more reminders).
  it('NULL reminders count as sent: three of them close the invoice and nothing rewrites them', async () => {
    const id = await overdue();
    for (const age of [20, 30, 40]) {
      await db.execute(sql`INSERT INTO invoice_notice (invoice_id, kind, day, error) VALUES (${id}, 'reminder', (now() AT TIME ZONE 'Europe/Belgrade')::date - ${age}::int, NULL)`);
    }
    expect(await run(working().providers)).toBe(0);
    expect((await notices(id)).map((n) => n.error)).toEqual([null, null, null]);
  });

  // F9: unallocated credit alone never silences a reminder; only an allocation the operator made does.
  it('credit on the account does not stop reminders; an allocation that covers the invoice does', async () => {
    const id = await overdue();
    const clientId = (await db.execute<{ client_id: string }>(sql`SELECT client_id FROM invoice WHERE id = ${id}`)).rows[0].client_id;
    const op = (await db.execute<{ id: string }>(sql`INSERT INTO operator (email, display_name, password_hash) VALUES ('credit@example.rs', 'c', 'x') RETURNING id`)).rows[0].id;
    const payment = (await db.execute<{ id: string }>(sql`
      INSERT INTO payment (client_id, amount_minor, currency, received_on, source, created_by)
      SELECT ${clientId}::uuid, 500000, i.currency, (now() AT TIME ZONE 'Europe/Belgrade')::date, 'manual', ${op}::uuid FROM invoice i WHERE i.id = ${id} RETURNING id`)).rows[0].id;
    const ok = working().providers;
    // 500000 of credit against an open 100000, nothing allocated: still reminded.
    expect(await run(ok)).toBe(1);
    await ageNotices(id, 8);
    // Allocated but the invoice row was left 'issued' (a state the posting code never writes): the open amount is 0, no reminder.
    await db.execute(sql`INSERT INTO payment_allocation (payment_id, invoice_id, amount_minor) VALUES (${payment}, ${id}, 100000)`);
    expect(await run(ok)).toBe(0);
  });

  // 0017: a credit note lowers what is still owed, so a payment of the reduced amount ends the reminders.
  it('a partly credited invoice is not reminded once the payments cover the credited total', async () => {
    const id = await overdue();
    const clientId = (await db.execute<{ client_id: string }>(sql`SELECT client_id FROM invoice WHERE id = ${id}`)).rows[0].client_id;
    const op = (await db.execute<{ id: string }>(sql`INSERT INTO operator (email, display_name, password_hash) VALUES ('credit2@example.rs', 'c', 'x') RETURNING id`)).rows[0].id;
    const payment = (await db.execute<{ id: string }>(sql`
      INSERT INTO payment (client_id, amount_minor, currency, received_on, source, created_by)
      SELECT ${clientId}::uuid, 60000, i.currency, (now() AT TIME ZONE 'Europe/Belgrade')::date, 'manual', ${op}::uuid FROM invoice i WHERE i.id = ${id} RETURNING id`)).rows[0].id;
    await db.execute(sql`INSERT INTO payment_allocation (payment_id, invoice_id, amount_minor) VALUES (${payment}, ${id}, 60000)`);
    const ok = working().providers;
    // 100000 total, 60000 paid: 40000 still owed, reminded.
    expect(await run(ok)).toBe(1);
    await ageNotices(id, 8);
    await db.execute(sql`UPDATE invoice SET credited_minor = 40000 WHERE id = ${id}`);
    expect(await run(ok)).toBe(0);
  });

  it('does not mail an invoice that was voided after the claim committed', async () => {
    const id = await overdue();
    const { providers, sent } = working();
    const racing: Providers = { ...providers, mailer: { send: providers.mailer.send } };
    const job: Job = {
      name: 'invoice-reminders',
      everyMs: 0,
      run: async (tx, env) => {
        const out = await sweepInvoiceReminders(tx, env, racing);
        if (typeof out === 'number') throw new Error('expected an afterCommit outcome');
        const send = out.afterCommit!;
        return {
          ...out,
          afterCommit: async (d: Db, e: NodeJS.ProcessEnv) => {
            await d.execute(sql`UPDATE invoice SET status = 'void', voided_at = now(), void_reason = 'test' WHERE id = ${id}`);
            await send(d, e);
          },
        };
      },
    };
    await runDueJobs(db, [job], new Map(), {});
    expect(sent).toHaveLength(0);
    expect(await notices(id)).toEqual([{ error: 'invoice_not_issued' }]);
  });

  it('a mailer that hangs ends as outcome_unknown instead of stalling the batch', async () => {
    const id = await overdue();
    const hang: Providers = { ...working().providers, mailer: { send: () => new Promise<void>(() => undefined) } };
    const job: Job = { name: 'invoice-reminders', everyMs: 0, run: (tx, env) => sweepInvoiceReminders(tx, env, hang, 50) };
    await runDueJobs(db, [job], new Map(), {});
    expect(await notices(id)).toEqual([{ error: 'outcome_unknown' }]);
  });

  it('does not repeat on the same day, repeats after 8 days, stops after 3', async () => {
    const id = await overdue();
    const ok = working().providers; // a failed attempt would not count, so the mailer must work
    await run(ok);
    expect(await run(ok)).toBe(0);
    expect(await notices(id)).toHaveLength(1);

    // 6 days later is still too soon.
    await ageNotices(id, 6);
    expect(await run(ok)).toBe(0);

    await ageNotices(id, 2);
    expect(await run(ok)).toBe(1);
    expect(await notices(id)).toHaveLength(2);

    await ageNotices(id, 8);
    expect(await run(ok)).toBe(1);
    expect(await notices(id)).toHaveLength(3);

    await ageNotices(id, 30);
    expect(await run(ok)).toBe(0);
    expect(await notices(id)).toHaveLength(3);
  });

  it('skips invoices that are not overdue, are paid, or have no client email', async () => {
    const ok = await overdue();
    await overdue({ dueDate: '2999-01-01' });
    await overdue({ status: 'paid' });
    await overdue({ email: null });
    await overdue({ email: '' });
    expect(await run(working().providers)).toBe(1);
    const { rows } = await db.execute<{ invoice_id: string }>(sql`SELECT invoice_id FROM invoice_notice`);
    expect(rows).toEqual([{ invoice_id: ok }]);
  });

  const working = () => {
    const sent: string[] = [];
    const providers: Providers = {
      sef: { send: async () => ({ sefId: 'x' }) },
      pdf: { render: async () => ({ ref: 'x' }) },
      mailer: { send: async (m) => void sent.push(m.to) },
    };
    return { providers, sent };
  };
  const failing: Providers = {
    sef: { send: async () => ({ sefId: 'x' }) },
    pdf: { render: async () => ({ ref: 'x' }) },
    mailer: { send: async () => { throw new Error('smtp password hunter2'); } },
  };

  it('a mailer that works leaves error null; a crash leaves the plain code', async () => {
    const id = await overdue();
    const { providers, sent } = working();
    await run(providers);
    expect(sent).toHaveLength(1);
    expect(await notices(id)).toEqual([{ error: null }]);

    await ageNotices(id, 8);
    await run(failing);
    expect((await notices(id)).map((n) => n.error)).toEqual([null, 'provider_error']);
  });

  it('the notice is "sending", never null, until the mailer returned (worker died after commit)', async () => {
    const id = await overdue();
    // The claim transaction commits; the afterCommit step never runs.
    await withTransaction(db, (tx) => sweepInvoiceReminders(tx, {}, working().providers));
    expect(await notices(id)).toEqual([{ error: 'sending' }]);

    // A fresh claim still holds its slot: no second reminder is sent meanwhile.
    expect(await run(working().providers)).toBe(0);

    // A claim nobody finished is closed as unknown, and it is not a sent reminder.
    await db.execute(sql`UPDATE invoice_notice SET created_at = now() - interval '20 minutes' WHERE invoice_id = ${id}`);
    await run(working().providers);
    expect(await notices(id)).toEqual([{ error: 'outcome_unknown' }]);
  });

  it('a failed attempt does not use up one of the 3 reminders', async () => {
    const id = await overdue();
    for (let i = 0; i < 2; i++) {
      await run(failing);
      await ageNotices(id, 1);
    }
    expect((await notices(id)).map((n) => n.error)).toEqual(['provider_error', 'provider_error']);
    const { providers, sent } = working();
    for (let i = 0; i < 4; i++) {
      await run(providers);
      await ageNotices(id, 8);
    }
    expect(sent).toHaveLength(3);
    expect((await notices(id)).filter((n) => n.error === null)).toHaveLength(3);
  });

  it('a broken mailer writes at most 3 failed rows per invoice, however many days pass', async () => {
    const id = await overdue();
    for (let i = 0; i < 6; i++) {
      await run(failing);
      await ageNotices(id, 1);
    }
    expect((await notices(id)).map((n) => n.error)).toEqual(['provider_error', 'provider_error', 'provider_error']);
    // The cap is per invoice: another overdue invoice still gets its attempts.
    const other = await overdue();
    expect(await run(failing)).toBe(1);
    expect(await notices(other)).toHaveLength(1);
  });

  it('a failed attempt does not delay the next day, but a sent one does for exactly 7 days', async () => {
    const id = await overdue();
    await run(failing);
    await ageNotices(id, 1);
    expect(await run(working().providers)).toBe(1);
    await ageNotices(id, 6); // sent 6 days ago
    expect(await run(working().providers)).toBe(0);
    await ageNotices(id, 1); // sent exactly 7 days ago
    expect(await run(working().providers)).toBe(1);
  });

  it('a failing status write for one notice does not leave the others at "sending"', async () => {
    const a = await overdue();
    const b = await overdue();
    await db.execute(sql.raw(`
      CREATE FUNCTION notice_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$;
      CREATE TRIGGER notice_boom BEFORE UPDATE ON invoice_notice FOR EACH ROW WHEN (NEW.invoice_id = '${a}') EXECUTE FUNCTION notice_boom();`));
    try {
      await run(working().providers);
    } finally {
      await db.execute(sql.raw('DROP TRIGGER notice_boom ON invoice_notice; DROP FUNCTION notice_boom()'));
    }
    expect(await notices(b)).toEqual([{ error: null }]);
    expect(await notices(a)).toEqual([{ error: 'sending' }]);
  });
});
