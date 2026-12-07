import type { Db, Tx } from '../db/database.module';
import type { Actor } from '../operators/operators.service';
import { DeliveryChannel, notImplemented } from './billing-state';
import type { InvoiceDetail } from './invoices.service';
import type { Providers } from './providers/providers';

// A claimed row: the worker holds it in `sending` and calls the provider after the claim commits (B17).
export interface Claim {
  invoiceId: string;
  channel: DeliveryChannel;
  claimedAt: Date;
}

// Task 4 (lane delivery) fills these in.
export async function claimDeliveries(_tx: Tx, _limit: number): Promise<Claim[]> {
  throw new Error('not implemented: phase 4 task 4');
}

export async function deliverClaims(_db: Db, _claims: Claim[], _providers: Providers): Promise<number> {
  throw new Error('not implemented: phase 4 task 4');
}

export async function failStaleSending(_tx: Tx): Promise<number> {
  throw new Error('not implemented: phase 4 task 4');
}

export async function retryDelivery(_db: Db, _id: string, _channel: DeliveryChannel, _actor: Actor): Promise<InvoiceDetail> {
  throw notImplemented();
}
