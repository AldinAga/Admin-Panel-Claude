import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KeySet } from '@platform/licensing';
import { AuditService } from '../src/audit/audit.service';
import type { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeyStore } from '../src/keys/key-store';
import { KeysService } from '../src/keys/keys.service';

export const DAY = 86_400_000;

// Activation (Task 10) does not exist yet, so licence specs insert the rows an
// activation would leave behind, directly.
export interface Seed {
  clientId: string;
  productId: string;
  productKey: string;
  planId: string;
  subscriptionId: string;
}

export async function seedSubscription(
  db: Db,
  opts: {
    now: Date;
    periodEndInDays?: number;
    leaseDays?: number;
    graceDays?: number;
    status?: string;
    expiryMode?: string;
  },
): Promise<Seed> {
  const productKey = `prod_${randomUUID().slice(0, 8)}`.replace(/-/g, '_');
  const [client] = await db.insert(schema.client).values({ name: 'Klijent' }).returning();
  const [product] = await db
    .insert(schema.product)
    .values({
      key: productKey,
      name: 'Proizvod',
      leaseDays: opts.leaseDays ?? 30,
      graceDays: opts.graceDays ?? 7,
      defaultExpiryMode: opts.expiryMode ?? 'hard_lock',
    })
    .returning();
  await db.insert(schema.productModule).values([
    { productId: product.id, key: 'pos', name: 'POS', core: true },
    { productId: product.id, key: 'kds', name: 'KDS' },
  ]);
  await db.insert(schema.productLimitType).values({ productId: product.id, key: 'sms', name: 'SMS', unit: 'count' });
  const [plan] = await db
    .insert(schema.plan)
    .values({
      productId: product.id,
      name: 'Plan',
      modules: ['kds'],
      limits: { sms: 100 },
      priceMinor: 1000,
      currency: 'RSD',
      period: 'month',
    })
    .returning();
  const [sub] = await db
    .insert(schema.subscription)
    .values({
      clientId: client.id,
      productId: product.id,
      planId: plan.id,
      status: opts.status ?? 'active',
      currentPeriodStart: new Date(opts.now.getTime() + Math.min(-1, (opts.periodEndInDays ?? 365) - 1) * DAY),
      currentPeriodEnd: new Date(opts.now.getTime() + (opts.periodEndInDays ?? 365) * DAY),
    })
    .returning();
  return { clientId: client.id, productId: product.id, productKey, planId: plan.id, subscriptionId: sub.id };
}

export async function seedInstallation(db: Db, subscriptionId: string, status = 'active'): Promise<string> {
  const [inst] = await db
    .insert(schema.installation)
    .values({ subscriptionId, kind: 'on_prem', name: 'Lokal', status, publicKey: status === 'pending' ? null : 'pk' })
    .returning();
  return inst.id;
}

// A real KeysService over a throwaway key directory, rotated once, so the
// signatures a spec produces verify against the published key set.
export async function makeKeys(db: Db): Promise<{ keys: KeysService; dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'license-keys-'));
  const keys = new KeysService(db, new AuditService(), new KeyStore(() => dir));
  return { keys, dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

// What an installation trusts: the root a product pins is the first published set.
export async function publishedKeySet(db: Db): Promise<KeySet> {
  const rows = await db.select().from(schema.keySet).orderBy(schema.keySet.issuedAt);
  const last = rows[rows.length - 1].envelope as { payload: KeySet };
  return { issued_at: last.payload.issued_at, keys: last.payload.keys };
}

