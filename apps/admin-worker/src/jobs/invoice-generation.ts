import type { Tx } from '../../../admin-api/src/db/database.module';

// Issues next-period invoices behind BILLING_AUTO_INVOICE (B2, B21). Task 1 (lane invoices) replaces this stub.
export async function sweepInvoiceGeneration(_tx: Tx, _env: NodeJS.ProcessEnv): Promise<number> {
  throw new Error('not implemented: phase 4 task 1');
}
