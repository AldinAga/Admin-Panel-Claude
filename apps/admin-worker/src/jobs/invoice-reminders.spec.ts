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

  it('sends one reminder to an overdue invoice and records the Noop error', async () => {
    const id = await overdue();
    expect(await run()).toBe(1);
    expect(await notices(id)).toEqual([{ error: 'email_not_configured' }]);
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
    expect(await run()).toBe(1);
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
