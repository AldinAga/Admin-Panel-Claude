import type { BillingConfig } from '../config';
import type { Tx } from '../db/database.module';
import type { Actor } from '../operators/operators.service';
import type { InvoiceMode } from './billing-state';

// Shared by the manual route and the worker job. Task 1 (lane invoices) fills this in.
export async function issueInvoice(
  _tx: Tx,
  _input: { subscriptionId: string; mode: InvoiceMode },
  _actor: Actor | null,
  _config: BillingConfig,
): Promise<{ id: string }> {
  throw new Error('not implemented: phase 4 task 1');
}
