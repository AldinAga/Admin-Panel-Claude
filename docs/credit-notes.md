# Credit notes (knjižno odobrenje)

Owner decision (B11): once an invoice has gone to SEF, or money was allocated to it, the correction is a credit
note, not a void. A void stays possible only while `sef_status` is `not_applicable`, `pending` or `failed` (not
`outcome_unknown`), nothing is allocated, and no credit note exists. A refused void answers 409 `invoice_locked`
and the invoice page then offers the credit note.

## Document

Table `credit_note` (migration `0017_credit_note.sql`). Number `YYYY-KNNNNN` from its own counter table
`credit_note_number_counter`, taken in the same transaction as the insert (the upsert locks the counter row), so a
failed insert returns the number. Currency is RSD only; an EUR invoice answers 422 `currency_unsupported`.
`invoice.credited_minor` holds the sum of the invoice's credit notes.

## Effects, in one transaction under the invoice row lock

Lock order: invoice, subscription, then the feed lock inside the period extension. No payment row is locked
(F9 and a reversal lock payment before invoice).

1. The amount may not exceed `total - credited` (409 `over_credit`).
2. Money paid beyond what the invoice still asks for is released from its posted allocations, newest payment
   first. It reappears as unallocated credit on those payments, which the operator allocates with
   `POST /payments/:id/allocations` (F9).
3. Credited in full: status `credited`, `paid_at` cleared. Otherwise, an `issued` invoice that payments now cover
   becomes `paid` and the subscription period is extended (B10).
4. Everywhere an open amount is computed (posting, bank matching, suggestions, billing summary, reminders) the
   credited amount is deducted.

## API

| Route | Permission | Notes |
|---|---|---|
| `POST /admin/v1/invoices/:id/credit-notes` | `invoice.write` + fresh TOTP | body `{ amountMinor, reason }`, 201 with the credit note |
| `GET /admin/v1/credit-notes` | `client.read` | `?invoiceId=`, `limit`, `cursor` |
| `GET /admin/v1/credit-notes/:id` | `client.read` | |

Invoice list and detail carry `creditedMinor`; the detail carries `creditNotes`. Errors: 404 `invoice_not_found`,
404 `credit_note_not_found`, 409 `invoice_void`, 409 `over_credit`, 409 `credit_note_number_exhausted`,
422 `currency_unsupported`, 422 `validation_error` / `unknown_field`. Audit: `credit_note.issue`, `credit_note.sef`.

## SEF

`sef_status` is `pending` only when the invoice itself reached SEF (`sef_status = sent`). For any other invoice
(`not_applicable`, `pending`, `sending`, `failed`) the note is `not_applicable` and the `credit_note.issue` audit entry
carries `sefSkipped`; a note is not sent later if the invoice reaches SEF afterwards. One attempt is made right after
the commit through `SefProvider.sendCreditNote`, with gross, net, VAT and rate. The Noop provider throws
`sef_not_configured`, so the note is stored as `failed` with that code; it is never shown as sent. There is no retry
endpoint, worker or sweep of rows left in `pending` or `sending` yet. That must be closed (reuse the invoice delivery
claim and `outcome_unknown` rules) before a real SEF adapter is switched on.

## VAT split and protection (migration `0018_credit_note_vat.sql`)

Each note stores `net_minor`, `vat_minor` and `vat_rate_bp` (the invoice's rate). VAT is the invoice VAT in proportion
to the credited amount, half up; the credit that uses up the invoice takes exactly the VAT that is left, so the notes
of one invoice never carry more than the invoice. A non-payer invoice (rate 0) gives VAT 0. A trigger refuses DELETE
of a credit note and any change of its number, invoice, client, reason, amounts, rate, currency or creator; only the
SEF delivery columns can move.
