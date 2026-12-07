import type { Tx } from '../db/database.module';
import type { Actor } from '../operators/operators.service';

// B10: moves the subscription period to the paid invoice's period. Returns whether anything changed.
// Task 2 (lane payments) fills this in.
export async function extendForPaidInvoice(_tx: Tx, _invoiceId: string, _actor: Actor): Promise<boolean> {
  throw new Error('not implemented: phase 4 task 2');
}
