# Billing (phase 4)

How invoices, payments and bank statements work in the Admin Panel, as the code does it today.
Route details are in [admin-api.md](admin-api.md#phase-4-billing). Every rule below was read from
`apps/admin-api/src/billing` and `apps/admin-worker/src/jobs`. Anything we could not check against
code or a source is marked **unverified**.

No real SEF, PDF or mail provider exists yet. All three are Noop and fail on purpose, so no invoice
is ever reported as sent. See "Switching to a real provider" at the end.

## Invoice lifecycle

An invoice has one stored status.

| Status | Meaning | How it gets there |
| --- | --- | --- |
| `issued` (Izdata) | Created, not fully paid | Manual `POST /invoices` or the worker job |
| `paid` (Plaćena) | Posted payments cover the total | A payment allocation brings `paidMinor` to `totalMinor` |
| `void` (Stornirana) | Cancelled, number kept | `POST /invoices/:id/void` |

Two facts are never stored, only computed on every read: `paidMinor` (the sum of allocations from
`posted` payments) and `overdue` (`status = 'issued'` and `due_date` before today in Europe/Belgrade,
shown as Dospela).

Transitions:

- `issued` to `paid`: when a payment is posted and the allocations reach the total. The same transaction extends the subscription (see "Payments and period extension").
- `paid` to `issued`: when a payment is reversed and `paidMinor` drops below the total.
- `issued` to `void`: needs `invoice.write` and a fresh TOTP. Allowed only while the invoice is `issued`, has no posted allocation and its `sef_status` is `not_applicable`, `pending` or `failed`. A `failed` SEF status with the error `outcome_unknown` blocks the void, because SEF may already hold the invoice. Anything else answers `409 invoice_locked`.
- `void` is final. There is no credit note (knjižno odobrenje) in this phase.

One live invoice per subscription and period start: a unique index on `(subscription_id, period_start)`
for every status except `void` makes a second invoice for the same period impossible. After a void,
the period can be invoiced again by hand (`POST /invoices`) with a new number. The automatic job never
does this: it skips a period that has any invoice, void ones included, so a void is never undone by the
next sweep.

### What an invoice contains

- Period: from `period_start` to `period_end` (the end is exclusive). The end is the start plus one month or one year, from the plan. Plain PostgreSQL interval arithmetic, so a month-end start drifts (31 Jan, 28 Feb, 28 Mar). Upgrade to an anchor day when a client complains.
- Dates: `issue_date` is today in Europe/Belgrade (the day the invoice is really created, never back-dated). `due_date` is the later of today and the period's start date. There is no payment term field. A next-period invoice issued on the 15th of the month before the period is due on the day the period starts, and a renew invoice is due the day it is issued.
- One line: `<product>, plan <plan>, DD.MM.YYYY–DD.MM.YYYY` (the last covered day), quantity 1.
- Currency: dinars only (owner decision, 9 December 2026). Plans can be created and changed only in `RSD` (`422` otherwise), and `POST /invoices` and the worker refuse a plan in another currency (`422 currency_not_supported`, no number is used). The database CHECK still allows `EUR`, so an old EUR plan stays readable and can be edited while its currency stays EUR, but it is never invoiced. A payment only allocates to invoices of its own currency.
- Seller and buyer are copied into the invoice row (`seller`, `buyer`) when it is issued. Changing the client later does not change an issued invoice. The `seller` snapshot also carries `paymentCode` (see "Payment code").

### Numbering

The number is `YYYY-NNNNN`, for example `2026-00042`. The year is the calendar year of the issue date in
Europe/Belgrade, so an invoice issued at 00:30 local time on 1 January belongs to the new year. One
counter row per year (`invoice_number_counter`) is incremented with `INSERT ... ON CONFLICT DO UPDATE`
in the same transaction as the invoice. A rollback gives the number back, so committed numbers have no gaps. A void invoice keeps its number.
The counter stops at 99999 per year (the reference needs five digits for it). The next issue answers `409 invoice_number_exhausted` and rolls back; going on needs a new reference format.

Gap audit (9 December 2026). The claim of a number and the invoice insert were already in one transaction under the counter row lock, so the usual paths (failed insert, rollback, concurrent issuers) left no gap. Two holes remained and are closed:

- `issueInvoice` now runs inside its own savepoint. Before, a caller that caught our error and kept its transaction would have committed the claimed number (a gap) or an invoice without its audit row. Now the number, the invoice, its line and its audit row go back together. All checks that can fail on our side (currency, client number) run before the claim.
- Migration 0015 adds a trigger: an invoice row cannot be deleted and its `number` cannot be changed (void keeps the number). `TRUNCATE` is not affected, so the test harness still works.

Tests: `invoice-issuer-policy.spec.ts` (caller that carries on after a failure, 10 concurrent issuers with 3 failing inserts give 1 to 7) and the older `invoice-numbering.e2e-spec.ts`.

### Payment reference (model 97)

Code: `reference97.ts`. Since 9 December 2026 the reference is tied to the client: control number, the client number, the invoice number's digits.

1. Client number: `client.client_number`, a stable integer given to every client once (migration 0015, identity column, never reused), written with 6 digits (`000007`). Above 999999 the invoice is refused (`422 client_number_invalid`).
2. Base: the 6 client digits followed by the invoice number without the dash, `CCCCCCYYYYNNNNN` (15 digits). The year and sequence keep the reference unique per invoice, because `invoice.reference` is unique.
3. Append `00` to the base and read it as one integer.
4. Control number: 98 minus the remainder of that integer modulo 97, padded to two digits.
5. Reference: control number followed by the base, 17 digits. Stored in `invoice.reference` without the model.

Invoices issued before this change keep their old 11-digit reference (control number and `YYYYNNNNN`). The database CHECK accepts 11 or 17 digits, `isValidReference97` and the matching code accept both, and nothing is rewritten.

Check by hand: the base followed by the control number leaves remainder 1 modulo 97.

NBS example (Prilog 2, tačka 8 of the NBS payment-order instruction, as cited in the code and in
`reference97.spec.ts`): base `567812154820012`, with `00` appended `56781215482001200`, control number
`54`, reference `54567812154820012`. This is the first test vector. We did not open the NBS PDF while writing this
file; the vector comes from the test.

Our own example: client number 7, invoice `2026-00042`: base `000007202600042`, control number `94`, reference `94000007202600042`. The next invoice of the same client, `2026-00043`, is `91000007202600043`. An old invoice `2026-00042` has reference `32202600042`.

How the payer enters it: the payment slip has two fields. In "Model" the payer enters `97`. In "Poziv
na broj" the payer enters `94-000007202600042` (the panel shows the reference as control number, dash, rest,
and has copy buttons for both fields). A bank statement may print `97 94-000007202600042`, `9794000007202600042` or
`94000007202600042`. Matching strips spaces and dashes and drops a leading `97` only when exactly a whole reference (11 or 17 digits)
remains after it, so a reference whose control digits are `97` is not damaged. A bank export that stored the
field as a number loses the zero of control digits 02 to 09; the zero is put back only when the result is a correct
model 97 reference (10 or 16 digits, 12 or 18 with the model).

### Payment code (sifra placanja)

`BILLING_PAYMENT_CODE`, three digits, default `221`. It is copied into the invoice's `seller` snapshot as
`paymentCode` when the invoice is issued, so a later change does not touch invoices already out.

**Status: predlog, ceka knjigovodju (proposal, waiting for the accountant).** 221 (the code the NBS guide names for
goods and services bought by legal entities) is a working default, not an agreed value, and it is not frozen as a
decision. Until the accountant answers, the rule is the same for every buyer: one code per invoice, the configured
one, whether or not the buyer has a PIB. A buyer without a PIB (an individual) therefore also gets 221 for now; if
the accountant wants a different code for individuals, the issuer will choose it per buyer type, and only invoices
issued after that change carry it. Invoices issued meanwhile keep the code they were issued with (the snapshot is
immutable); correcting one means a credit note and a new invoice. Because of that, confirm the code, or set the
variable explicitly, before `BILLING_AUTO_INVOICE` is switched on and before the first invoice goes to a client.
Nothing prints it yet (PDF is Noop); it is stored so the PDF and the IPS QR can use it.

The code accepts only digits in the base. The NBS rule also has a letter conversion table, which an invoice reference never needs.

### VAT

Configured per deployment, not per client or plan. Two seller variants are supported:

- `BILLING_SELLER_VAT_STATUS=payer` (default): VAT at `BILLING_VAT_RATE_BP`.
- `BILLING_SELLER_VAT_STATUS=non_payer`: VAT is 0 on every invoice and `BILLING_VAT_NOTE` is printed on it. The process refuses to start without the note, and refuses an explicit `BILLING_VAT_RATE_BP` other than 0 (it does not override it silently).

- `BILLING_VAT_RATE_BP`: rate in basis points, default `2000` (20 %), range 0 to 10000.
- `BILLING_VAT_NOTE`: legal text printed on the invoice. Required when the rate is `0` (and always for a non-payer), otherwise optional. The process refuses to start without it at rate 0, and the database has a CHECK that agrees.
- VAT is the net amount times the rate, rounded half up, in integer arithmetic (`BigInt`). No float touches money. Total is net plus VAT.
- The rate and the note are copied into the invoice (`vat_rate_bp`, `vat_note`) when it is issued.

**Unverified:** the exact wording of the exemption note (the legal article of the VAT law that applies
to the owner) and whether the owner is in the VAT system at all. The owner supplies the text.

### When the worker issues invoices

Job `invoice-generation`, hourly, only when `BILLING_AUTO_INVOICE=true` and all five seller variables are set.

- Issue day (owner rule, 9 December 2026): the invoice for a period is issued on the 15th of the month BEFORE the month the period starts, Belgrade time. A period starting on 1 April is invoiced from 15 March 00:00 Belgrade; a period starting on 20 March from 15 February; one starting on 1 January from 15 December of the year before. `BILLING_ISSUE_DAY` (default 15, range 1 to 28) sets the day. The month is read from the Belgrade date of the period start and stepped back with a date interval in SQL, so DST changes and the session time zone do not move it (`invoice-schedule.ts`, tested around both changes and the year wrap).
- This replaces `BILLING_LEAD_DAYS` (days before the period end). The old variable is gone and a process that still sets it stops at start with a message naming `BILLING_ISSUE_DAY`, so nobody keeps tuning a dead knob. The staging compose file does not pass it; check any other environment before deploying.
- The hourly job issues from that day on, whenever it runs; `issue_date` is the real day of issue. A worker that was down on the 15th issues on the 16th. Manual `POST /invoices` is not tied to the issue day.
- Selected subscriptions: plan price above 0 and plan currency `RSD`; status `trial`, `active` or `past_due`; `cancel_at` empty or after the period end; no invoice of any status (void included) for `period_start = current_period_end`; the issue day reached; and `current_period_end` not more than the product's `graceDays` in the past.
- Skipped on purpose: `suspended` and older lapsed subscriptions, and cancelled ones. The operator issues a `renew` invoice by hand for those.
- At most 100 subscriptions per run. Each one runs in its own transaction, so one failure (logged with the subscription id) rolls back only its own number and the batch goes on.
- Without a seller the job logs a warning once per run and writes nothing.
- B2, the switch: `BILLING_AUTO_INVOICE` defaults to off. It must be exactly `true` or `false`, anything else stops the process at start.

**First run on staging.** The first tick after the worker starts with the switch on is the first run, and
the job has no memory of earlier runs. It issues an invoice for every eligible subscription at once, up to
100. On staging that means every demo subscription with a paid RSD plan whose issue day has passed
(or whose period ended less than the product's grace days ago) gets a real number from the year counter. The numbers
cannot be handed back afterwards. The invoices can be voided (Stornirana) while their SEF status is
`failed`, and a void keeps its number. Then the delivery job tries SEF, PDF and email, and with Noop
providers all of them end `failed`. Daily reminders start trying once an invoice is overdue and
the client has an email, and each attempt is a notice row with `email_not_configured`. Staging does
not pass the billing variables to the containers yet (`infra/staging/docker-compose.yml` sets only
`DATABASE_URL` and `SIGNING_KEYS_DIR`), so today nothing is issued there. Turn the switch on only after the owner approves, and expect the whole batch in the first hour.
The checklist is right below.

Manual issuing (`POST /invoices`) needs no switch, only the seller:

- `mode: "next"`: `period_start` is the subscription's `current_period_end`.
- `mode: "renew"`: `period_start` is midnight today in Europe/Belgrade. Allowed only when the paid period is over. While it still runs the answer is `422 not_billable`. A double click collides on the unique index, and a renew also collides with any live invoice that still covers today (`409 invoice_exists`). A renew is also refused while an older unpaid (`issued`) invoice exists for the subscription (`409 unpaid_invoice_exists`): void it first, or send `force: true` in the body to issue anyway.
- Free plans (price 0) and cancelled subscriptions answer `422 not_billable`. A missing seller answers `422 seller_not_configured`.

### Staging first-run checklist

1. Confirm with the owner that numbers on staging may be spent. The counter has no reset.
2. Set the five `BILLING_SELLER_*` values and `BILLING_AUTO_INVOICE=true` in the worker environment (the compose file does not pass them yet).
3. Count the candidates first: subscriptions with a paid plan, status `trial`, `active` or `past_due`, in RSD, whose issue day (15th of the month before the next period) has passed, or whose period ended within the grace days.
4. After the first hour, look at `GET /admin/v1/invoices`. Expect `sef`, `pdf` and `email` to end `failed` with the three `*_not_configured` codes.
5. To undo: void the invoices you do not want (needs a fresh TOTP each). The numbers stay used. A voided period is not invoiced again automatically; to bill it, issue it by hand.
6. To stop: set `BILLING_AUTO_INVOICE=false` and restart the worker. Existing invoices stay.

## Payments and period extension

A payment belongs to one client and has one currency. It can be created by hand (`POST /payments`) or by
posting a bank statement line. Allocations are explicit: each says how much of the payment goes to which invoice.

Rules:

- The allocations may not exceed the payment amount, and an allocation may not exceed the invoice's open amount. Both answer `409 over_allocation`.
- The rest of the payment stays unallocated and is shown as credit on the client (`creditMinor` on the payment, `creditMinor` in the client billing summary). An overpayment is booked this way for the full excess; nothing allocates it automatically.
- The operator moves credit to a later invoice with `POST /payments/:id/allocations` (`{ invoiceId, amountMinor }`, `invoice.write`, audit `payment.allocate`). The amount may not exceed the payment's remaining credit or the invoice's open amount (`409 over_allocation`); a reversed payment answers `409 payment_reversed`. Lock order: payment row, invoice, subscription, feed lock.
- Invoice reminders stop only when allocations leave the invoice with no open amount. Credit on the account that nobody allocated does not stop them.
- Cash paid in EUR (switch `BILLING_EUR_CASH=true`): the operator sends `currency: "EUR"`, `eurMinor` (euro cents) and `nbsRate` (the NBS middle rate: a string with a dot and at most 4 decimals, 50 to 300) instead of `amountMinor`. The server derives the RSD amount as `eurMinor x nbsRate`, rounded half up to the para, books the payment in RSD and keeps `eurMinor` and `nbsRate` on it (migration 0016). Allocations and credit are RSD and use the derived amount. Invoices are RSD only, so a EUR invoice cannot be paid this way. A reversal reverses the RSD amount and leaves the EUR amount and the rate on the payment. The payment is only recorded, nothing is fiscalised. With the switch off, any `currency: "EUR"` request answers `422 eur_cash_disabled`. Bank import lines in EUR are never matched to an RSD invoice and cannot be allocated to one (`422 currency_mismatch`); nothing in the bank line post body converts them.
- Every invoice must belong to the same client (`422 client_mismatch`), be in the payment's currency (`422 currency_mismatch`) and not be void (`422 invoice_not_open`).
- A `paid` invoice has an open amount of 0.
- A manual payment cannot be dated in the future (Belgrade date).

Period extension (B10), in the same transaction as the allocation that completes the invoice:

1. The invoice becomes `paid` and gets `paid_at`.
2. If the invoice's `period_end` is after the subscription's `current_period_end`, the subscription period becomes the invoice's period (`period_start` to `period_end`). An invoice for an older period never moves the period back.
3. If the new end is after now and the status is `trial`, `past_due` or `suspended`, the status becomes `active`.
4. A `cancelled` subscription is never changed, although the invoice is still marked paid.
5. A change writes audit `subscription.extend` (actor: the operator who posted), a change-feed row and the outbox event `subscription.changed`. The outbox worker then reissues the licences with the new `valid_until`. Only an event whose payload says `change: 'status'` (a status-only patch or the expiry sweep) may be answered with the latest revision, and only when that revision is already a full copy of what would be issued (same payload apart from id, revision and issue time, signed by the current key, same grace; a period-bound licence must end at the new period end, a lease must have at least half of its span left at that moment, so this one condition depends on the clock; at exactly half the copy is kept). A payment or period change, a plan, module, limit or product change, a key rotation or revoke, and any event without `change` or with an unknown one always get a new revision, whatever the clock says. This is the same path as every other subscription change. When a paid invoice leaves the period alone (cancelled subscription, or the period already reaches the invoice's end), audit `subscription.extend_skipped` records the invoice and the period instead.

B28, a payment that arrives after the paid period fully passed: the invoice is paid and the period moves to
the invoice's period, but the new end is already in the past, so the status stays `past_due` or `suspended`.
The payment response carries `periodElapsed: true` for that case. The operator then issues a `renew`
invoice. There is no automatic credit or free period. The wording shown in the web UI for this case
was not checked here.

### Reversal

`POST /payments/:id/reverse`, `invoice.write`, fresh TOTP, with a reason.

- The payment goes `posted` to `reversed`. Its allocations stay on record but stop counting.
- Each invoice whose `paidMinor` falls below its total goes `paid` back to `issued`.
- **The subscription period is not rolled back.** The audit entry carries `note: "period not rolled back"`. If the licence should shrink, the operator changes the subscription through its own PATCH. This is on purpose: a wrong click must not take a licence away.
- A bank line posted as this payment goes back to `unmatched` and can be posted again.
- A second reversal answers `409 payment_reversed`.

## Bank statement import

Format (B13), one canonical format. A real bank export has to be converted to it outside the panel
until the owner supplies a sample export. A mapping for that bank is then one parser preset.

- UTF-8 (a BOM is allowed) or Windows-1250. The API takes the file as `content` (text) or `contentBase64` (raw bytes; valid UTF-8 stays UTF-8, anything else is read as Windows-1250). A `content` that already contains the replacement character U+FFFD is refused with 422, because the client decoded a non-UTF-8 file as UTF-8 and the names are lost. Header row required. At most 512 KiB (bytes, not characters) and 5000 data rows.
- Delimiter `;` or `,`, chosen by which one is more frequent in the header line. RFC 4180 quotes. Blank lines are ignored.
- Header names are exact but case does not matter. Column order is free. `datum`, `iznos` and `valuta` are required.

| Column | Required | Content |
| --- | --- | --- |
| `datum` | yes | `DD.MM.YYYY` (a trailing dot is allowed) or `YYYY-MM-DD`, a real calendar date |
| `iznos` | yes | Decimal comma or dot, at most 2 decimals, debits (skipped) as `-100,00`, `(100,00)` or `100,00-`. `1.234,50` and `1234.50` work. `1.234` is refused as ambiguous. |
| `valuta` | yes | `RSD` or `EUR` |
| `uplatilac` | no | Payer name |
| `racun` | no | Payer account |
| `poziv_na_broj` | no | Payment reference |
| `svrha` | no | Purpose of payment |
| `id_transakcije` | no | Bank transaction id |

Example:

```
datum;iznos;valuta;uplatilac;racun;poziv_na_broj;svrha;id_transakcije
15.12.2026;1.200,00;RSD;Hotel Primer d.o.o.;265-1000000000123-45;97 32-202600042;Uplata po fakturi;TX-8841
15.12.2026;-350,00;RSD;JKP Primer;160-0000000000012-34;;Troskovi;TX-8842
16.12.2026;50,00;EUR;Jane Doe;;;Gift;
```

Any row error rejects the whole file with `422 csv_invalid` and a message such as `Red 3, kolona iznos: ...`
(the row number counts the header as row 1). A zero amount is an error.
Debits (negative amounts) are skipped and counted in `skippedDebits`.

### Deduplication

- The same file again (sha256 of the content): `409 import_exists`.
- A line is identified by its fingerprint. With `id_transakcije`: the bank id plus booked date, amount and currency. Without: date, amount, currency, payer account, reference and purpose, plus the occurrence number of that exact content in the file. Two identical transfers on one day are two lines and stay two in a later overlapping export.
- A line already stored by an earlier import is stored again with status `duplicate`, is never offered for posting and is counted in `duplicates`.
- Fields are hashed as a JSON array, so a `|` or a quote in a text field cannot shift a field boundary.
- Residual risk: a bank that reuses an id for another transaction with the same date, amount and currency is read as one.

### Matching (B14)

Matching only suggests, never posts. A credit line whose reference digits equal an `issued` invoice's
reference, in the same currency, gets `suggestedInvoice` and status `suggested`. `matchExact` is true when
its amount equals the invoice's open amount. A line without a match is `unmatched`. Nothing is guessed from
payer names. Reference digits are normalised first: spaces and dashes are removed, a leading `97` is dropped
only when a whole reference (11 or 17 digits) remains, and a value with any other character cannot match.

Line statuses: `unmatched`, `suggested`, `posted`, `ignored`, `duplicate`.

### Posting lines

- One line: `POST /bank-imports/:id/lines/:lineId/post` with `clientId` and optional allocations. Amount, date and currency come from the line, never from the body. The line is claimed first (`unmatched` or `suggested` to `posted`), so two posts of one line cannot both win: the loser gets `409 line_not_open`.
- All exact lines of one import: `POST /bank-imports/:id/post-exact`. Each line runs in its own transaction, so one failure does not block the rest. The answer lists `posted` and `failed` with a code per line. One call takes at most 500 exact lines in line order; `next` in the answer is the line to pass as `?after=` for the rest (null when done), and the import page does that on its own. A reminder with an empty `error` always counts as sent, also one written by the older code, so the cap of 3 holds.
- Drop a line without a payment: `POST /bank-imports/:id/lines/:lineId/ignore`.
- A reversed payment gives its line back as `unmatched`.

## Delivery

Three channels per invoice: SEF (e-invoice), PDF and email. Each has its own status.

| Channel | Statuses | Starts as |
| --- | --- | --- |
| SEF | `not_applicable`, `pending`, `sending`, `sent`, `failed` | `pending` only when `BILLING_SEF_MODE=on` AND the buyer has a PIB (non-empty), else `not_applicable` |
| PDF | `pending`, `sending`, `ready`, `failed` | `pending` always |
| Email | `not_applicable`, `pending`, `sending`, `sent`, `failed` | `pending` when the client has `contact_email` at issue time, else `not_applicable` |

State machine (job `invoice-delivery`, every minute, 10 invoices per channel per run):

1. Claim: inside the job lock, `pending` becomes `sending` and `*_claimed_at` is stamped. Void invoices are never claimed. Email is claimed only when the PDF is `ready`.
2. Send: after the claim commits, outside any lock, the worker calls the provider.
3. Record: `sending` becomes `sent` (`ready` for PDF) or `failed`, with a conditional UPDATE that must match the claim stamp. A run that lost the row records nothing. Every outcome writes an audit row (`invoice.sef`, `invoice.pdf`, `invoice.email`, actor `system`).
4. Stale: a row left in `sending` for more than 15 minutes becomes `failed` with `outcome_unknown` and is never sent again by the worker, because the provider may already hold it.
5. Retry: only an operator moves `failed` back to `pending` (`POST /invoices/:id/retry-delivery`).

Order per invoice: PDF before email. While the PDF is `pending` or `sending` the email waits. When the PDF is `failed`, the email is failed at once with `pdf_unavailable`, without a provider call.

A retry of SEF whose error is `outcome_unknown` (or an old `provider_error`) needs `"confirmDuplicateRisk": true` in the body.
Without it the answer is `409 confirm_required`. The operator should look the invoice up in SEF first.
The flag is written to the audit entry `invoice.delivery_retry`.

### Failure codes

Stored in `sef_error`, `pdf_error`, `email_error` and in `invoice_notice.error`.

| Code | Meaning |
| --- | --- |
| `sef_not_configured` | The SEF provider is Noop. Nothing was sent. |
| `pdf_not_configured` | The PDF renderer is Noop. No file exists. |
| `email_not_configured` | The mailer is Noop. Nothing was sent. |
| `no_recipient` | The email channel was pending, but the client has no email any more when the job ran. |
| `outcome_unknown` | A claim stayed `sending` for 15 minutes (a crash or a lost record), the provider call timed out after 60 seconds, or the SEF call failed with an error that is not a known code (socket reset, bad response). The provider may or may not have the invoice. Check before retrying. |
| `invoice_void` | The invoice was voided after the claim and before the provider call. Nothing was sent. |
| `pdf_unavailable` | The email could not go out because the PDF failed. Retry the PDF first, then the email. |
| `provider_error` | The PDF renderer or the mailer threw an error that is not one of the above (on the SEF channel such an error is stored as `outcome_unknown`). The error text is in the worker log. No real provider exists yet, so you will not see it today. |
| `sending` (notice only) | A reminder is claimed and the mail is in flight. |

B16 (changed 9 December 2026): the seller decides whether SEF is used at all. `BILLING_SEF_MODE` is `off` (default: the seller is not a VAT payer and not a registered voluntary SEF user, nothing goes to SEF) or `on`. There is no client type column, so a non-empty PIB stands for "legal entity", as in the original plan. Invoices to buyers without a PIB, and every invoice with the mode off, are `not_applicable`.

With the Noop providers and SEF mode on, every invoice with a PIB ends with SEF `failed` (`sef_not_configured`), PDF
`failed` (`pdf_not_configured`) and email `failed` (`pdf_unavailable`). An invoice without a PIB, or any invoice with the mode off, shows SEF `not_applicable`.
This is the expected state until real providers are switched on. A retry will fail the same way.

### Reminders

Job `invoice-reminders`, every 24 hours (and on the first tick after a worker start; the unique key below makes that harmless).

- Candidates: `issued` and overdue invoices whose client has an email.
- At most 3 reminders per invoice, at least 7 Belgrade days apart. Failed attempts do not count toward the 3 or the 7 days. A reminder in `outcome_unknown` may have reached the client, so it holds the 7-day gap, but it is not one of the 3.
- Cap on failures: an invoice with 3 failed attempts (a mailer error other than the ones below) is not tried again, so a dead mailer cannot write a row per invoice per day for ever. These never count toward that cap: `email_not_configured` (the Noop mailer; the row is deleted, nothing was tried), `invoice_not_issued` (the invoice was paid or voided after the claim; the mail is not sent) and `outcome_unknown`. Running with Noop mail for weeks therefore costs nothing: the day a real mailer is configured, every overdue invoice is reminded. To retry an invoice that hit the cap of 3, delete its failed `invoice_notice` rows.
- Every provider call (mail, SEF, PDF) is cut off after 60 seconds (`PROVIDER_TIMEOUT_MS`) and stored as `outcome_unknown`, so a hung provider cannot block the outbox behind it.
- Each attempt is an `invoice_notice` row, unique per invoice, kind and Belgrade day, so a restarted worker cannot mail twice on one day.
- The row is claimed with `error = 'sending'`, the mail is sent after commit, then `error` is set to empty (sent) or to a code. A claim left in `sending` for more than 15 minutes becomes `outcome_unknown`.
- 100 invoices per run. Reminders are not audited, the notice rows are the record. The mail text is `Podsetnik: faktura <broj>` / `Faktura <broj> je dospela <datum>.`
- With the Noop mailer nothing is recorded (see above); the delivery job still shows `email_not_configured` on the invoice itself.

## Environment variables

| Variable | Default | Read by | What it does and what it refuses |
| --- | --- | --- | --- |
| `BILLING_AUTO_INVOICE` | `false` | API (boot check), worker | `true` lets the worker issue invoices. Any value other than `true` or `false` stops the process. |
| `BILLING_ISSUE_DAY` | `15` | worker | Day of the month before the period start from which the worker issues that period's invoice (Belgrade time). Integer 1 to 28. Replaces `BILLING_LEAD_DAYS`, which now stops the process if it is still set. |
| `BILLING_SELLER_VAT_STATUS` | `payer` | API, worker | `payer` or `non_payer`. A non-payer has VAT 0 and needs `BILLING_VAT_NOTE`; an explicit non-zero `BILLING_VAT_RATE_BP` is refused. |
| `BILLING_SEF_MODE` | `off` | API, worker | `off` or `on`. Only `on` lets invoices to buyers with a PIB start as SEF `pending`. |
| `BILLING_PAYMENT_CODE` | `221` | API, worker | Three-digit payment code (sifra placanja) stored in the invoice's seller snapshot. **Predlog, ceka knjigovodju** (see "Payment code"); the same code for buyers with and without a PIB. |
| `BILLING_EUR_CASH` | `false` | API (read on every payment request) | Exactly `true` allows manual payments with `currency: "EUR"`. Anything else, or unset, refuses them with `422 eur_cash_disabled`. |
| `BILLING_VAT_RATE_BP` | `2000` | API, worker | VAT in basis points, integer 0 to 10000. |
| `BILLING_VAT_NOTE` | empty | API, worker | Exemption text. Required (non-empty) when the rate is 0, else the process stops. |
| `BILLING_SELLER_NAME` | empty | API, worker | Seller name on the invoice. |
| `BILLING_SELLER_PIB` | empty | API, worker | Seller PIB. |
| `BILLING_SELLER_MB` | empty | API, worker | Seller registration number (matični broj). |
| `BILLING_SELLER_ADDRESS` | empty | API, worker | Seller address. |
| `BILLING_SELLER_ACCOUNT` | empty | API, worker | Seller bank account. |
| `SEF_PROVIDER` | `noop` | API, worker | Only `noop` exists. Any other value stops the process. |
| `INVOICE_PDF_PROVIDER` | `noop` | API, worker | Only `noop` exists. Any other value stops the process. |
| `MAIL_PROVIDER` | `noop` | API, worker | Only `noop` exists. Any other value stops the process. |

The five `BILLING_SELLER_*` variables go together: all five or none. A partial set stops the process and
names the missing ones. With none set, manual issuing answers `422 seller_not_configured` and the worker job
writes nothing. Values are trimmed.

The API and the worker both parse these at start (`parseBillingConfig`), so a bad value is a deploy-time
failure, not a failure at the first invoice.

## Switching to a real provider

This is a checklist for the owner and for the phase that writes the adapter. It is not a claim that
anything works. Items under "to verify" were not checked against current SEF documentation or Serbian
law while writing this file.

### SEF

1. The owner obtains the SEF API key and the issuing company's data (spec section 17, item 3) and stores the key in the secrets manager (ADR-0022). Never in env files in the repo.
2. Settle the open questions below against the current SEF documentation and, where it is a tax rule, with the owner's accountant.
3. Implement `SefProvider` in `apps/admin-api/src/billing/providers/`, add its name to the accepted values of `SEF_PROVIDER` in `config.ts`, wire it in `providersFrom`, and test it against the SEF demo environment.
4. Deploy with `SEF_PROVIDER` still `noop`. Then switch it on staging, retry one failed invoice (`retry-delivery`, channel `sef`) and confirm it in the SEF demo UI.
5. Only then switch production.

To verify before switching:

- **EUR invoices.** Not an open question for now: plans and invoices are RSD only. If EUR comes back, whether a domestic B2B invoice priced in EUR may go to SEF as it is, or must also carry RSD at the NBS middle rate, is unknown.
- **VAT exemption wording.** The text for `BILLING_VAT_NOTE` and how SEF expects an exempt line to be coded (VAT category and exemption reason).
- **Credit notes and cancellation.** The code voids an invoice only while SEF holds nothing (`not_applicable`, `pending`, `failed`) and never after `sent`. What SEF requires to correct or cancel an accepted invoice (credit note, SEF-side cancel) and the deadlines are unknown. Credit notes are not built.
- **`outcome_unknown` recovery.** Whether SEF can be asked by our invoice number, so an operator (or the adapter) can tell if it already has the invoice before a retry. The adapter should be idempotent on our number if SEF allows it.
- **Buyer data.** Whether `buyer.pib` alone is enough to route to SEF or SEF's buyer registry must be checked. The code marks an invoice for SEF when `BILLING_SEF_MODE` is on and the client has a PIB, which also covers a PIB-holder that is not an SEF participant. How SEF answers then is unknown.
- **Payment reference on the e-invoice.** Whether SEF carries model 97 and the reference, and in which field.
- **Rounding.** Whether SEF's own rounding of line and total VAT matches ours (one line per invoice, half up).
- **Numbering.** Whether SEF accepts our `YYYY-NNNNN` series as the invoice number.

### PDF and email

The same five steps apply, without step 2 (but still read the provider's data-protection terms).

- PDF adapter: implement `PdfRenderer` and add its name to `INVOICE_PDF_PROVIDER`. It must print the seller, buyer, line, VAT rate and note, the reference with model 97, and the account. To verify: the mandatory contents of an invoice under Serbian VAT rules (not checked here).
- Mail adapter: implement `Mailer` and add its name to `MAIL_PROVIDER`. Check the sender domain (SPF and DKIM) before the first send. Reminders use the same mailer.
- Wiring the "silent installation" alert email to the mailer is separate work and not part of this phase (phase 3 promise, one file once a real mailer exists).

### Owner-run checklist

1. Decide the open questions above (EUR, exemption note, credit notes) and write the answers in this file.
2. Hand over the SEF API key through the secrets manager, and send one anonymised bank export so a parser preset can be written.
3. Set the five seller variables and the VAT variables on the target environment.
4. Staging first: provider on, one invoice, one retry, confirm in the SEF demo UI.
5. Check the invoice list filter `sef=failed` is empty or understood before production.
6. Production: switch one provider at a time (SEF, then PDF, then mail), and watch the first day's invoices.
7. Only then turn on `BILLING_AUTO_INVOICE` in production, because the first run issues invoices for every eligible subscription at once.
