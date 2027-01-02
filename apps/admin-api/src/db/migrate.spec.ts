import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { DEFAULT_MIGRATIONS_DIR, migrate } from './migrate';
import { setupTestDb, resetDb, rebuildSchema, TestDb } from '../../test/db-harness';

// Role -> permissions exactly as in the plan's permissions table (Ruling R2).
const READ = ['client.read', 'subscription.read', 'installation.read', 'product.read', 'plan.read', 'audit.read'];
const SALES_WRITE = ['client.write', 'subscription.write', 'installation.create'];
const OWNER_ONLY = ['product.write', 'plan.write', 'service_token.manage', 'key.rotate', 'operator.manage', 'outbox.manage'];
const EXPECTED: Record<string, string[]> = {
  owner: [...READ, ...SALES_WRITE, 'installation.revoke', 'release.target', 'invoice.write', ...OWNER_ONLY],
  sales: [...READ, ...SALES_WRITE],
  support: [...READ, 'installation.revoke', 'release.target'],
  finance: [...READ, 'invoice.write'],
  readonly: [...READ],
};

describe('destructive harness helpers', () => {
  it('refuse to run on a database whose name does not end in _test', async () => {
    const { testDatabaseUrl } = await import('../../test/db-harness');
    const url = new URL(testDatabaseUrl());
    url.pathname = '/postgres';
    const pool = new Pool({ connectionString: url.toString() });
    try {
      await expect(resetDb(drizzle(pool))).rejects.toThrow(/_test/);
      await expect(rebuildSchema(pool)).rejects.toThrow(/_test/);
      // Nothing happened: the maintenance database still has its catalogue.
      const { rows } = await pool.query('select count(*)::int as n from pg_database');
      expect(rows[0].n).toBeGreaterThan(0);
    } finally {
      await pool.end();
    }
  });
});

describe('migrate (real Postgres)', () => {
  let t: TestDb;
  let pool: Pool;

  beforeAll(async () => {
    t = await setupTestDb();
    pool = t.pool;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('applies every migration on a fresh schema, then reports nothing to do', async () => {
    await rebuildSchema(pool);
    expect(await migrate(pool)).toEqual(['0001_init.sql', '0002_totp_last_step.sql', '0003_audit_seq.sql', '0004_limit_type_deprecated.sql', '0005_signing_key_retire_after.sql', '0006_outbox_backoff.sql', '0007_session_absolute_and_outbox_permission.sql', '0008_owner_invite.sql', '0009_owner_invite_attempts.sql', '0010_heartbeat_monitoring.sql', '0011_releases.sql', '0012_crash_reports.sql', '0013_idempotency.sql', '0014_billing.sql', '0015_billing_policy.sql', '0016_payment_eur_cash.sql', '0017_credit_note.sql', '0018_credit_note_vat.sql', '0019_credit_note_sef_retry.sql', '0020_worker_heartbeat.sql', '0021_alert_state.sql', '0022_api_key.sql', '0023_subscription_discount.sql', '0024_totp_lockout.sql', '0025_api_key_totp_failures.sql', '0026_api_key_permissions.sql', '0027_alert_abandoned_at.sql']);
    expect(await migrate(pool)).toEqual([]);
  });

  it('0015 numbers the clients that already exist, and running it a second time changes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-0015-'));
    try {
      for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
        if (f < '0015') writeFileSync(join(dir, f), readFileSync(join(DEFAULT_MIGRATIONS_DIR, f)));
      }
      await rebuildSchema(pool);
      await migrate(pool, dir);
      await pool.query(`insert into client (name) values ('Prvi'), ('Drugi'), ('Treci')`);
      // A database already at 0014 gets the billing migrations, in lane order.
      expect(await migrate(pool)).toEqual(['0015_billing_policy.sql', '0016_payment_eur_cash.sql', '0017_credit_note.sql', '0018_credit_note_vat.sql', '0019_credit_note_sef_retry.sql', '0020_worker_heartbeat.sql', '0021_alert_state.sql', '0022_api_key.sql', '0023_subscription_discount.sql', '0024_totp_lockout.sql', '0025_api_key_totp_failures.sql', '0026_api_key_permissions.sql', '0027_alert_abandoned_at.sql']);
      const first = (await pool.query('select name, client_number from client order by name')).rows;
      expect(first.map((r) => r.client_number).sort()).toEqual([1, 2, 3]);
      // Same file again, by hand: nothing moves and nothing fails.
      await pool.query(readFileSync(join(DEFAULT_MIGRATIONS_DIR, '0015_billing_policy.sql'), 'utf8'));
      expect((await pool.query('select name, client_number from client order by name')).rows).toEqual(first);
      // New clients continue after the existing ones.
      const next = (await pool.query(`insert into client (name) values ('Cetvrti') returning client_number`)).rows[0].client_number;
      expect(next).toBeGreaterThan(3);
      // The reference column takes the old and the new length, nothing else.
      const defs = (await pool.query(`select pg_get_constraintdef(oid) as d from pg_constraint where conrelid = 'invoice'::regclass and contype = 'c' and conname like '%reference%'`)).rows;
      expect(defs).toHaveLength(1);
      expect(defs[0].d).toMatch(/\{11\}.*\{17\}/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review T2/gap: the billing migrations run against a database that already holds invoices, payments, bank lines and
  // a credit note, so the new CHECKs and the 0018 backfill meet real old rows.
  it('0015 to 0018 upgrade a populated database: old rows pass every new check, the credit note gets its VAT split', async () => {
    const copyUpTo = (limit: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'mig-pop-'));
      for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR)) if (f < limit) writeFileSync(join(dir, f), readFileSync(join(DEFAULT_MIGRATIONS_DIR, f)));
      return dir;
    };
    const dirs = [copyUpTo('0015'), copyUpTo('0018')];
    try {
      await rebuildSchema(pool);
      await migrate(pool, dirs[0]);
      const op = (await pool.query(`insert into operator (email, display_name, password_hash) values ('old@example.rs', 'Old', 'x') returning id`)).rows[0].id;
      const client = (await pool.query(`insert into client (name) values ('Stari klijent') returning id`)).rows[0].id;
      const product = (await pool.query(`insert into product (key, name) values ('pos', 'POS') returning id`)).rows[0].id;
      const plan = (await pool.query(`insert into plan (product_id, name, price_minor, currency, period) values ($1, 'P', 1200, 'RSD', 'month') returning id`, [product])).rows[0].id;
      const sub = (
        await pool.query(
          `insert into subscription (client_id, product_id, plan_id, status, current_period_start, current_period_end)
           values ($1, $2, $3, 'active', now() - interval '1 month', now()) returning id`,
          [client, product, plan],
        )
      ).rows[0].id;
      const inv = async (n: number, status: string, paid: boolean) =>
        (
          await pool.query(
            `insert into invoice (number, reference, client_id, subscription_id, period_start, period_end, issue_date, due_date, currency,
                                  vat_rate_bp, net_minor, vat_minor, total_minor, status, paid_at, buyer, seller, sef_status, email_status)
             values ($1, $2, $3, $4, now() - $5 * interval '1 month', now() - ($5 - 1) * interval '1 month', current_date, current_date, 'RSD',
                     2000, 1000, 200, 1200, $6, ${paid ? 'now()' : 'null'}, '{}', '{}', 'not_applicable', 'not_applicable') returning id`,
            [`2026-${String(n).padStart(5, '0')}`, `1234567${String(n).padStart(4, '0')}`, client, sub, n, status],
          )
        ).rows[0].id as string;
      const paidInv = await inv(1, 'paid', true);
      await inv(2, 'issued', false);
      const imp = (await pool.query(`insert into bank_import (created_by, filename, file_sha256, line_count, credit_count, skipped_debits, duplicates) values ($1, 'a.csv', 'sha', 1, 1, 0, 0) returning id`, [op])).rows[0].id;
      const line = (
        await pool.query(
          `insert into bank_statement_line (import_id, line_no, booked_on, amount_minor, currency, fingerprint, status) values ($1, 1, current_date, 1200, 'RSD', 'fp1', 'posted') returning id`,
          [imp],
        )
      ).rows[0].id;
      const pay = (
        await pool.query(
          `insert into payment (client_id, amount_minor, currency, received_on, source, bank_line_id, created_by) values ($1, 1200, 'RSD', current_date, 'bank_import', $2, $3) returning id`,
          [client, line, op],
        )
      ).rows[0].id;
      await pool.query(`insert into payment_allocation (payment_id, invoice_id, amount_minor) values ($1, $2, 1200)`, [pay, paidInv]);
      const before = (await pool.query(`select count(*)::int as n from invoice`)).rows[0].n;

      expect(await migrate(pool, dirs[1])).toEqual(['0015_billing_policy.sql', '0016_payment_eur_cash.sql', '0017_credit_note.sql']);
      expect((await pool.query(`select reference from invoice where id = $1`, [paidInv])).rows[0].reference).toMatch(/^[0-9]{11}$/);
      expect((await pool.query(`select client_number from client`)).rows).toEqual([{ client_number: 1 }]);
      await pool.query(
        `insert into credit_note (number, invoice_id, client_id, reason, amount_minor, currency, sef_status, created_by)
         values ('2026-K00001', $1, $2, 'stara napomena', 600, 'RSD', 'not_applicable', $3)`,
        [paidInv, client, op],
      );

      expect(await migrate(pool)).toEqual(['0018_credit_note_vat.sql', '0019_credit_note_sef_retry.sql', '0020_worker_heartbeat.sql', '0021_alert_state.sql', '0022_api_key.sql', '0023_subscription_discount.sql', '0024_totp_lockout.sql', '0025_api_key_totp_failures.sql', '0026_api_key_permissions.sql', '0027_alert_abandoned_at.sql']);
      expect((await pool.query(`select count(*)::int as n from invoice`)).rows[0].n).toBe(before);
      expect((await pool.query(`select net_minor::int as net, vat_minor::int as vat, vat_rate_bp as bp from credit_note`)).rows).toEqual([{ net: 500, vat: 100, bp: 2000 }]);
      // The upgraded database enforces the new rules on the old note too.
      await expect(pool.query(`delete from credit_note`)).rejects.toThrow(/cannot be deleted/);
      await expect(pool.query(`update credit_note set number = '2026-K00009'`)).rejects.toThrow(/cannot be changed/);
    } finally {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    }
  });

  it('0026 gives the keys that already exist their operator\'s current permissions, and an empty list when there are none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-0026-'));
    try {
      for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR)) if (f < '0026') writeFileSync(join(dir, f), readFileSync(join(DEFAULT_MIGRATIONS_DIR, f)));
      await rebuildSchema(pool);
      await migrate(pool, dir);
      const mkOp = async (email: string) =>
        (await pool.query(`insert into operator (email, display_name, password_hash) values ($1, 'Op', 'x') returning id`, [email])).rows[0].id as string;
      const withRole = await mkOp('sales@example.rs');
      const noRole = await mkOp('bez-uloge@example.rs');
      await pool.query(`insert into operator_role (operator_id, role_id) select $1, id from role where key = 'sales'`, [withRole]);
      const mkKey = async (op: string, hash: string) =>
        pool.query(
          `insert into api_key (operator_id, name, key_hash, key_prefix, scope, expires_at) values ($1, 'k', $2, 'mk_x', '{read}', now() + interval '1 day')`,
          [op, Buffer.from(hash)],
        );
      await mkKey(withRole, 'hash-with-role');
      await mkKey(noRole, 'hash-no-role');
      expect(await migrate(pool)).toEqual(['0026_api_key_permissions.sql', '0027_alert_abandoned_at.sql']);
      const byOp = async (op: string) => (await pool.query(`select permissions from api_key where operator_id = $1`, [op])).rows[0].permissions as string[];
      expect([...(await byOp(withRole))].sort()).toEqual([...EXPECTED.sales].sort());
      expect(await byOp(noRole)).toEqual([]);
      const col = (await pool.query(`select is_nullable from information_schema.columns where table_name = 'api_key' and column_name = 'permissions'`)).rows;
      expect(col).toEqual([{ is_nullable: 'NO' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('after migration', () => {
    beforeEach(async () => {
      await resetDb(t.db);
    });

    it('0016 can run again without error and leaves its two columns and one check', async () => {
      const text = readFileSync(join(__dirname, 'migrations', '0016_payment_eur_cash.sql'), 'utf8');
      await pool.query(text);
      await pool.query(text);
      const { rows } = await pool.query(
        `select column_name from information_schema.columns where table_name = 'payment' and column_name in ('eur_minor', 'nbs_rate') order by 1`,
      );
      expect(rows.map((r) => r.column_name)).toEqual(['eur_minor', 'nbs_rate']);
      const { rows: n } = await pool.query(`select count(*)::int as n from pg_constraint where conname = 'payment_eur_cash_chk'`);
      expect(n[0].n).toBe(1);
    });
    it('0017 can run again without error and leaves one credited column and one status check', async () => {
      const text = readFileSync(join(__dirname, 'migrations', '0017_credit_note.sql'), 'utf8');
      await pool.query(text);
      await pool.query(text);
      const { rows } = await pool.query(`select count(*)::int as n from information_schema.columns where table_name = 'invoice' and column_name = 'credited_minor'`);
      expect(rows[0].n).toBe(1);
      const { rows: c } = await pool.query(`select count(*)::int as n from pg_constraint where conname in ('invoice_status_check', 'invoice_credited_range')`);
      expect(c[0].n).toBe(2);
      // By name alone the old check could survive under another name: look at what it says.
      const { rows: d } = await pool.query(`select pg_get_constraintdef(oid) as d from pg_constraint where conrelid = 'invoice'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%status%'`);
      expect(d.some((r) => /credited/.test(r.d))).toBe(true);
    });
    it('0018 can run again without error, keeps one split check and one guard trigger', async () => {
      const text = readFileSync(join(__dirname, 'migrations', '0018_credit_note_vat.sql'), 'utf8');
      await pool.query(text);
      await pool.query(text);
      const { rows } = await pool.query(`select (select count(*) from pg_constraint where conname = 'credit_note_vat_split')::int as c, (select count(*) from pg_trigger where tgname = 'credit_note_guard' and not tgisinternal)::int as t`);
      expect(rows[0]).toEqual({ c: 1, t: 1 });
    });
    it('creates the core tables', async () => {
      const { rows } = await pool.query(
        `select table_name from information_schema.tables where table_schema = 'public'`,
      );
      const names = rows.map((r) => r.table_name);
      expect(names).toEqual(expect.arrayContaining(['client', 'license', 'audit_event', 'schema_migrations']));
    });

    it('seeds exactly the role -> permission matrix from the permissions table', async () => {
      const { rows } = await pool.query(
        `select r.key as role, p.key as permission
           from role_permission rp
           join role r on r.id = rp.role_id
           join permission p on p.id = rp.permission_id`,
      );
      const actual: Record<string, string[]> = {};
      for (const row of rows) (actual[row.role] ??= []).push(row.permission);
      for (const k of Object.keys(actual)) actual[k].sort();
      const expected = Object.fromEntries(
        Object.entries(EXPECTED).map(([k, v]) => [k, [...v].sort()]),
      );
      expect(actual).toEqual(expected);
      const all = await pool.query(`select key from permission order by key`);
      expect(all.rows.map((r) => r.key)).toEqual([...new Set(Object.values(EXPECTED).flat())].sort());
    });

    it('keeps roles and permissions across resetDb', async () => {
      const { rows } = await pool.query(`select count(*)::int as n from role_permission`);
      expect(rows[0].n).toBe(Object.values(EXPECTED).flat().length);
    });

    it('rejects UPDATE and DELETE on audit_event as append-only', async () => {
      await pool.query(
        `insert into audit_event (actor_type, action, entity_type) values ('system', 'x.y', 'client')`,
      );
      await expect(pool.query(`update audit_event set action = 'tampered'`)).rejects.toThrow(/append-only/);
      await expect(pool.query(`delete from audit_event`)).rejects.toThrow(/append-only/);
      const { rows } = await pool.query(`select action from audit_event`);
      expect(rows).toEqual([{ action: 'x.y' }]);
    });

    it('rejects UPDATE and DELETE on key_set as append-only', async () => {
      await pool.query(`insert into key_set (issued_at, envelope) values (now(), '{}')`);
      await expect(pool.query(`update key_set set envelope = '{"a":1}'`)).rejects.toThrow(/append-only/);
      await expect(pool.query(`delete from key_set`)).rejects.toThrow(/append-only/);
    });

    async function seedSubscriptionParts() {
      const client = (await pool.query(`insert into client (name) values ('K') returning id`)).rows[0].id;
      const product = (await pool.query(`insert into product (key, name) values ('pos', 'POS') returning id`)).rows[0].id;
      const plan = (
        await pool.query(
          `insert into plan (product_id, name, price_minor, currency, period) values ($1, 'P', 1000, 'RSD', 'month') returning id`,
          [product],
        )
      ).rows[0].id;
      return { client, product, plan };
    }
    const insertSub = (p: { client: string; product: string; plan: string }, status: string) =>
      pool.query(
        `insert into subscription (client_id, product_id, plan_id, status, current_period_start, current_period_end)
         values ($1, $2, $3, $4, now(), now() + interval '30 days') returning id`,
        [p.client, p.product, p.plan, status],
      );

    it('allows only one live subscription per client and product, but a new one after cancelling', async () => {
      const p = await seedSubscriptionParts();
      const first = (await insertSub(p, 'active')).rows[0].id;
      await expect(insertSub(p, 'trial')).rejects.toMatchObject({ code: '23505' });
      await pool.query(`update subscription set status = 'cancelled' where id = $1`, [first]);
      await expect(insertSub(p, 'active')).resolves.toBeDefined();
    });

    it('rejects a subscription whose plan belongs to another product', async () => {
      const p = await seedSubscriptionParts();
      const other = (await pool.query(`insert into product (key, name) values ('other', 'O') returning id`)).rows[0].id;
      const otherPlan = (
        await pool.query(
          `insert into plan (product_id, name, price_minor, currency, period) values ($1, 'P2', 1, 'EUR', 'year') returning id`,
          [other],
        )
      ).rows[0].id;
      await expect(insertSub({ ...p, plan: otherPlan }, 'active')).rejects.toMatchObject({ code: '23503' });
    });

    it('rejects a subscription_change naming a different client than its subscription', async () => {
      const p = await seedSubscriptionParts();
      const sub = (await insertSub(p, 'active')).rows[0].id;
      const stranger = (await pool.query(`insert into client (name) values ('Stranger') returning id`)).rows[0].id;
      const ins = (clientId: string) =>
        pool.query(
          `insert into subscription_change (product_id, client_id, subscription_id, kind) values ($1, $2, $3, 'created')`,
          [p.product, clientId, sub],
        );
      await expect(ins(stranger)).rejects.toMatchObject({ code: '23503' });
      await expect(ins(p.client)).resolves.toBeDefined();
    });

    async function seedLicenseParts() {
      const p = await seedSubscriptionParts();
      const sub = (await insertSub(p, 'active')).rows[0].id;
      const inst = (
        await pool.query(
          `insert into installation (subscription_id, kind, name) values ($1, 'hosted', 'I') returning id`,
          [sub],
        )
      ).rows[0].id;
      await pool.query(`insert into signing_key (key_id, public_key, active_from) values ('k1', 'pk', now())`);
      return { inst, p, sub };
    }
    const insertLicense = (inst: string, revision: number, keyId = 'k1') =>
      pool.query(
        `insert into license (installation_id, revision, payload, envelope, key_id, issued_at, valid_until)
         values ($1, $2, '{}', '{}', $3, now(), now() + interval '1 day')`,
        [inst, revision, keyId],
      );

    it('rejects UPDATE and DELETE on license as append-only', async () => {
      const { inst } = await seedLicenseParts();
      await insertLicense(inst, 1);
      await expect(pool.query(`update license set valid_until = now()`)).rejects.toThrow(/append-only/);
      await expect(pool.query(`delete from license`)).rejects.toThrow(/append-only/);
    });

    it('rejects a license signed by an unknown key id', async () => {
      const { inst } = await seedLicenseParts();
      await expect(insertLicense(inst, 1, 'nope')).rejects.toMatchObject({ code: '23503' });
    });

    it('rejects license revision 0 (and only that violates a CHECK)', async () => {
      const { inst } = await seedLicenseParts();
      await expect(insertLicense(inst, 0)).rejects.toMatchObject({ code: '23514', constraint: 'license_revision_check' });
      await expect(insertLicense(inst, 1)).resolves.toBeDefined();
    });

    it('rejects a subscription period that does not end after it starts', async () => {
      const p = await seedSubscriptionParts();
      const ins = (end: string) =>
        pool.query(
          `insert into subscription (client_id, product_id, plan_id, status, current_period_start, current_period_end)
           values ($1, $2, $3, 'active', now(), ${end})`,
          [p.client, p.product, p.plan],
        );
      await expect(ins('now()')).rejects.toMatchObject({ code: '23514', constraint: 'subscription_period_check' });
      await expect(ins(`now() + interval '1 day'`)).resolves.toBeDefined();
    });

    it('requires an actor id unless the actor is the system', async () => {
      const ins = (type: string, actorId: string | null) =>
        pool.query(`insert into audit_event (actor_type, actor_id, action, entity_type) values ($1, $2, 'a', 'e')`, [
          type,
          actorId,
        ]);
      await expect(ins('operator', null)).rejects.toMatchObject({ code: '23514', constraint: 'audit_event_actor_check' });
      await expect(ins('system', null)).resolves.toBeDefined();
      await expect(ins('operator', '00000000-0000-0000-0000-000000000001')).resolves.toBeDefined();
    });

    it('limits product delivery kinds to a non-empty subset of on_prem/hosted', async () => {
      const ins = (kinds: string) =>
        pool.query(`insert into product (key, name, delivery_kinds) values ('dk', 'x', ${kinds})`);
      await expect(ins(`'{}'`)).rejects.toMatchObject({ code: '23514' });
      await expect(ins(`'{saas}'`)).rejects.toMatchObject({ code: '23514' });
      await expect(ins(`'{hosted}'`)).resolves.toBeDefined();
    });


    it('enforces the product key format', async () => {
      await expect(pool.query(`insert into product (key, name) values ('Bad Key', 'x')`)).rejects.toMatchObject({
        code: '23514',
      });
    });

    it('treats operator email as case-insensitive unique', async () => {
      const ins = (e: string) =>
        pool.query(`insert into operator (email, display_name, password_hash, status) values ($1, 'a', 'h', 'active')`, [e]);
      await ins('Boss@Example.com');
      await expect(ins('boss@example.com')).rejects.toMatchObject({ code: '23505' });
    });

    it('resetDb restarts identity columns', async () => {
      await t.db.execute(sql`insert into outbox_event (kind, payload) values ('subscription.changed', '{}')`);
      await resetDb(t.db);
      await t.db.execute(sql`insert into outbox_event (kind, payload) values ('installation.revoked', '{}')`);
      const { rows } = await pool.query(`select seq::int as seq from outbox_event`);
      expect(rows).toEqual([{ seq: 1 }]);
    });
  });

  describe('migrator behaviour with a scratch directory', () => {
    let dir: string;
    const tag = `tmpmig_${Date.now()}`;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'migrations-'));
    });
    afterEach(async () => {
      rmSync(dir, { recursive: true, force: true });
      await pool.query(`delete from schema_migrations where name like $1`, [`${tag}%`]);
      await pool.query(`drop table if exists ${tag}_a, ${tag}_b`);
    });

    it('applies files in name order and skips the ones already recorded', async () => {
      writeFileSync(join(dir, `${tag}_0002.sql`), `create table ${tag}_b (id int);`);
      writeFileSync(join(dir, `${tag}_0001.sql`), `create table ${tag}_a (id int);`);
      expect(await migrate(pool, dir)).toEqual([`${tag}_0001.sql`, `${tag}_0002.sql`]);
      expect(await migrate(pool, dir)).toEqual([]);
    });

    it('rolls a failing file back completely and does not record it', async () => {
      writeFileSync(join(dir, `${tag}_0001.sql`), `create table ${tag}_a (id int); select 1/0;`);
      await expect(migrate(pool, dir)).rejects.toThrow(/division by zero/);
      const exists = await pool.query(`select to_regclass('public.${tag}_a') as r`);
      expect(exists.rows[0].r).toBeNull();
      const rec = await pool.query(`select 1 from schema_migrations where name = $1`, [`${tag}_0001.sql`]);
      expect(rec.rowCount).toBe(0);
    });

    it('keeps earlier files applied when a later one fails', async () => {
      writeFileSync(join(dir, `${tag}_0001.sql`), `create table ${tag}_a (id int);`);
      writeFileSync(join(dir, `${tag}_0002.sql`), `select 1/0;`);
      await expect(migrate(pool, dir)).rejects.toThrow(/division by zero/);
      const rec = await pool.query(`select name from schema_migrations where name like $1`, [`${tag}%`]);
      expect(rec.rows).toEqual([{ name: `${tag}_0001.sql` }]);
    });
  });
});
