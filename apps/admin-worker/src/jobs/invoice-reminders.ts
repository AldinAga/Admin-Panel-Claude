import type { Tx } from '../../../admin-api/src/db/database.module';

// Daily reminders for overdue invoices (B19). Task 4 (lane delivery) replaces this stub.
export async function sweepInvoiceReminders(_tx: Tx, _env: NodeJS.ProcessEnv): Promise<number> {
  throw new Error('not implemented: phase 4 task 4');
}
