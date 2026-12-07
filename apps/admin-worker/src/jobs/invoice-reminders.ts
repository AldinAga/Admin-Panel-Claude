import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { ProviderError } from '../../../admin-api/src/billing/billing-state';
import { providersFrom, type Providers } from '../../../admin-api/src/billing/providers/providers';
import { safeErrorText } from '../../../admin-api/src/common/errors';
import { parseBillingConfig } from '../../../admin-api/src/config';
import type { Tx } from '../../../admin-api/src/db/database.module';
import type { JobOutcome } from '../jobs';

const logger = new Logger('InvoiceReminders');
const BATCH = 100;
// Failed attempts do not use up the 3 reminders, but a dead mailer must not add a row per invoice per day forever.
const MAX_FAILED = 3;

type Notice = {
  id: string;
  number: string;
  email: string;
  due: string;
}

// Daily reminders for overdue invoices (B19): at most 3 sent, at least 7 Belgrade days apart. The notice
// row is the claim (error 'sending'): its unique day key stops a restarted worker from mailing twice on
// one day. The mail is sent after commit and only then is `error` set to NULL (sent) or to a code
// (failed). A failed attempt does not count toward the 3 or the 7 days; a claim left in 'sending' by a
// dead worker is closed as outcome_unknown after 15 minutes. NULL therefore always means the mailer returned.
// (Rows written before this change with a NULL error are counted as sent.)
const SENT_OR_CLAIMED = sql`(n.error IS NULL OR n.error = 'sending')`;

export async function sweepInvoiceReminders(tx: Tx, _env: NodeJS.ProcessEnv, providers?: Providers): Promise<JobOutcome> {
  await tx.execute(sql`UPDATE invoice_notice SET error = 'outcome_unknown'
    WHERE kind = 'reminder' AND error = 'sending' AND created_at < now() - interval '15 minutes'`);
  const { rows } = await tx.execute<Notice>(sql`
    WITH today AS (SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date AS d),
    due AS (
      SELECT i.id, i.number, c.contact_email AS email, to_char(i.due_date, 'YYYY-MM-DD') AS due
      FROM invoice i JOIN client c ON c.id = i.client_id, today
      WHERE i.status = 'issued' AND i.due_date < today.d AND coalesce(c.contact_email, '') <> ''
        AND (SELECT count(*) FROM invoice_notice n WHERE n.invoice_id = i.id AND n.kind = 'reminder' AND ${SENT_OR_CLAIMED}) < 3
        AND (SELECT count(*) FROM invoice_notice n WHERE n.invoice_id = i.id AND n.kind = 'reminder' AND n.error IS NOT NULL AND n.error <> 'sending') < ${MAX_FAILED}
        AND NOT EXISTS (SELECT 1 FROM invoice_notice n WHERE n.invoice_id = i.id AND n.kind = 'reminder' AND ${SENT_OR_CLAIMED} AND n.day > today.d - 7)
      ORDER BY i.due_date, i.id
      LIMIT ${BATCH}
    ),
    ins AS (
      INSERT INTO invoice_notice (invoice_id, kind, day, error)
      SELECT due.id, 'reminder', today.d, 'sending' FROM due, today
      ON CONFLICT (invoice_id, kind, day) DO NOTHING
      RETURNING id, invoice_id
    )
    SELECT ins.id, due.number, due.email, due.due FROM ins JOIN due ON due.id = ins.invoice_id`);
  return {
    changed: rows.length,
    afterCommit: async (db, env) => {
      const p = providers ?? providersFrom(parseBillingConfig(env));
      for (const n of rows) {
        let error: string | null = null;
        try {
          await p.mailer.send({ to: n.email, subject: `Podsetnik: faktura ${n.number}`, text: `Faktura ${n.number} je dospela ${n.due}.` });
        } catch (err) {
          error = err instanceof ProviderError ? err.code : 'provider_error';
          if (!(err instanceof ProviderError)) logger.error(`Reminder for notice ${n.id} failed: ${safeErrorText(err)}`);
        }
        try {
          await db.execute(sql`UPDATE invoice_notice SET error = ${error} WHERE id = ${n.id} AND error = 'sending'`);
        } catch (err) {
          // Stays 'sending' and is closed as outcome_unknown later; the rest of the batch still gets recorded.
          logger.error(`Could not record reminder ${n.id}: ${safeErrorText(err)}`);
        }
      }
    },
  };
}
