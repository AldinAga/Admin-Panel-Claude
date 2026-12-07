import type { Tx } from '../db/database.module';
import type { Actor } from '../operators/operators.service';
import type { Currency } from './billing-state';

export interface PostPaymentInput {
  clientId: string;
  amountMinor: number;
  currency: Currency;
  receivedOn: string;
  reference: string;
  note: string;
  allocations: Array<{ invoiceId: string; amountMinor: number }>;
  source: 'manual' | 'bank_import';
  // Set for source 'bank_import': amount, currency, date and reference then come from the line, not from this input.
  bankLineId?: string;
}

// Task 2 (lane payments) fills these in.
export async function postPayment(_tx: Tx, _input: PostPaymentInput, _actor: Actor): Promise<{ id: string }> {
  throw new Error('not implemented: phase 4 task 2');
}

export async function reversePayment(_tx: Tx, _id: string, _reason: string, _actor: Actor): Promise<void> {
  throw new Error('not implemented: phase 4 task 2');
}
