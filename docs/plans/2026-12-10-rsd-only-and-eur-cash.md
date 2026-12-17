# RSD-only billing, EUR cash and invoice policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Plans and invoices exist only in dinars. A client may pay cash in dinars or in euros. A euro payment carries the NBS middle rate that the operator types in, and it is booked onto the dinar invoice as a dinar amount. The seller can run as VAT payer or non-payer, with SEF on or off, chosen by configuration. Corrections after SEF use a credit note.

**Architecture:** The ledger, allocations and credit stay in dinars. A euro cash payment is stored as a dinar payment (`amount_minor` is the derived dinar amount) plus three facts about what was handed over: euro amount, rate, rate date. Nothing downstream of the payment row learns about euros. Invoice policy (VAT mode, SEF mode, issue day, client reference, payment code) is read once at start from environment variables and copied into each invoice, the same way `BILLING_VAT_RATE_BP` is today.

**Tech Stack:**
- admin-api: NestJS, Drizzle, raw SQL for billing, Postgres 16; Jest unit, e2e and real-Postgres tiers.
- admin-worker: invoice-generation job.
- admin-web: Next.js, Vitest.

**Base:** branch `phase-4-billing` (worktree `D:/Claude/Admin Panel-docs-c` was cut from `origin/phase-4-billing` at 8904b6c). Code lanes start from the branch that has PR #12 merged, see "Ordering".

**Sources:** `docs/billing.md` (how billing works today), `apps/admin-api/src/db/migrations/0014_billing.sql`, `.superpowers/sdd/2026-12-07-phase-4-billing/legal-models-research.md`, `docs/billing/pitanja-za-knjigovodju.md` (questions for the accountant).

## Owner decisions (confirmed 2026-12-10)

1. Subscription plans and invoices are in RSD only. Everything toward the state (SEF and so on) is in RSD.
2. Cash may be paid in RSD or EUR. We only record the payment. Our system does not fiscalise it.
3. A euro cash payment carries the NBS middle rate that the operator enters. It is booked onto the RSD invoice.
4. Build both seller variants (VAT payer and non-payer) and both SEF modes, switched by config.
5. After an invoice is on SEF, a correction is a credit note (knjižno odobrenje): its own document, its own number series, a reference to the original invoice.
6. The payment reference (poziv na broj) is generated per client: model 97 over a client number plus the invoice sequence.
7. The payment code (šifra plaćanja) is a legal code. It is a config value, default `221`, marked unconfirmed until the accountant answers question 4.
8. Invoice numbers have no gaps. An invoice for a period that starts on the 1st of next month is issued on the 15th of the current month.

The accountant questionnaire stays open. The answers can change config values and wording. They do not change the structure below, with one exception noted under "Open questions" (question b).

## Global Constraints

- Money stays in integer minor units. The rate is an integer scaled by 10 000 (`nbs_rate_e4`). No float touches money, in SQL or in TypeScript (`BigInt` for the multiplication).
- User-facing strings are Serbian, as in the surrounding code. Code comments are English and explain the why.
- Every new variable is parsed strictly at start. A value outside its set stops the process, like `BILLING_AUTO_INVOICE`.
- Migrations are hand-written, open with a `--` comment, use `IF NOT EXISTS` guards, and take the next free number at merge time (0015 is the number as of 8904b6c).
- Concurrent writes use a claim or a row lock inside one transaction. Never read then write.
- Every guard a test claims ends with a mutation step. Run mutate, test, restore as separate commands and quote the failing line.
- Docs and code in this plan: no edits to `docs/billing/pitanja-za-knjigovodju.md` content beyond the proposal lines.

## Lanes

Four lanes, in this order. Each lane is its own branch and PR and starts after the previous one merged, because they share files (see the overlap table).

| Lane | Subject | File areas |
| --- | --- | --- |
| L1 | Invoice policy: RSD only, VAT and SEF modes, no-gap numbering, issue day, client reference, payment code | `apps/admin-api/src/plans/plans.service.ts`, `src/billing/invoice-issuer.ts`, `invoice-number.ts`, `reference97.ts`, `billing-state.ts`, `src/config.ts`, `apps/admin-worker/src/jobs/invoice-generation.ts`, `apps/admin-web/components/PlanForm.tsx`, `apps/admin-web/lib/schemas.ts`, migration for client number and reference |
| L2 | EUR cash | `src/billing/payments.service.ts`, `payment-posting.ts`, `bank-csv.ts` (foreign lines), `apps/admin-web/components/PaymentDialog.tsx`, `ReversePaymentDialog.tsx`, `lib/schemas.ts`, one migration on `payment` |
| L3 | Credit note | new `src/billing/credit-notes.*`, `src/billing/invoices.service.ts` (void rules), `providers/sef-provider.ts` (interface), `payments.service.ts` (open amount in the summary query), new web pages and dialog, one migration with new tables |
| L4 | Real SEF adapter (placeholder, not specified here) | `src/billing/providers/sef-provider.ts` and the delivery job. Out of scope for this document, listed so the order is visible. Starts only when the accountant has answered question 1 and owns the API key. |

Overlap and file-disjointness:

- L1 and L2 are disjoint except `apps/admin-web/lib/schemas.ts` (different schemas in the same file; rebase conflict is mechanical) and `billing-state.ts`. L2 does not change `CURRENCIES`, because bank lines and payments still carry EUR.
- L2 and L3 both touch `payments.service.ts`. L3 changes only the open-amount SQL in `billingSummary`. If L3 is built while L2 is open, L3 waits.
- L1 and L3 both touch `invoice-number.ts` if the credit note counter reuses its helper. L3 adds a sibling file and does not edit the invoice one.
- Migration numbers follow merge order, not lane number. Renumber at rebase.

## Ordering

The merge order of the open PRs is #9, #10 and #11, #12, #13. L1 and L2 start after #12 has merged, because #12 touches the invoice and payment files these lanes edit. Before starting, run `git log origin/<base> -- apps/admin-api/src/billing` and confirm no unmerged PR still edits the files in the table above. If #13 turns out to touch `payments.service.ts` or `PaymentDialog.tsx`, L2 waits for #13.

## Part A: B4, RSD only (lane L1, first task)

**Rule:** a plan has `currency = 'RSD'`. An invoice is issued only in RSD. The database CHECK stays `IN ('RSD', 'EUR')` on `plan`, `invoice`, `payment` and `bank_statement_line`, so old rows and foreign bank lines remain valid and no data migration runs.

### Task A1: Reject EUR on plans (API and form)

Files: `apps/admin-api/src/plans/plans.service.ts` (the `CURRENCIES` constant near line 39), `apps/admin-web/components/PlanForm.tsx` (the currency select near line 179), `apps/admin-web/lib/schemas.ts`.

- [ ] Step 1: Write failing tests. API: creating or updating a plan with `currency: 'EUR'` answers 422 with code `currency_not_supported` and the message "Planovi se vode samo u dinarima (RSD)." Update of an existing EUR plan to any value other than RSD is also refused; a plan that is still EUR can be archived or have its price left untouched only if the request does not send `currency`. Web: the form shows RSD as fixed text and sends `RSD`.
- [ ] Step 2: Run the tests, see them fail.
- [ ] Step 3: Change the plan service validation to accept only `RSD`. Keep reading `EUR` from the database without error so old rows load.
- [ ] Step 4: In `PlanForm.tsx` replace the select by a read-only "RSD" label. Remove the `EUR` option.
- [ ] Step 5: Run the tests, see them pass. Commit.

### Task A2: Refuse to issue an invoice from a non-RSD plan

Files: `apps/admin-api/src/billing/invoice-issuer.ts`, `apps/admin-worker/src/jobs/invoice-generation.ts`.

- [ ] Step 1: Failing e2e: a subscription whose plan row is EUR (inserted by SQL, since the API refuses it) answers `422 plan_currency_unsupported` on manual `POST /invoices`, and the worker job skips it and logs the subscription id once per run. No number is consumed (counter unchanged after the call).
- [ ] Step 2: Implement the check inside the same statement that selects the subscription, so the counter is not incremented before the refusal. Put the currency test before the number allocation.
- [ ] Step 3: Pass, commit.

### Task A3: Guard query for existing EUR rows

None are expected. Prove it, and keep a check that would catch one.

- [ ] Step 1: Add `apps/admin-api/scripts/check-rsd-only.sql` with three counts: `plan` where `currency <> 'RSD'`, `invoice` where `currency <> 'RSD'`, `subscription` joined to a non-RSD plan with an open period. Output is three numbers.
- [ ] Step 2: Run it against staging and production through the existing database access. Record the three numbers in the PR description. Expected: 0, 0, 0.
- [ ] Step 3: If any number is above 0, stop. Do not migrate rows. Ask the owner what to do with that plan (usually: archive the plan and re-issue the subscription on an RSD plan).
- [ ] Step 4: Add an e2e that runs the same three counts against the test database and expects 0 after the standard fixtures, so a fixture that creates an EUR plan fails the suite.

### Part A test list

- Plan create and update with EUR refused (API); form has no EUR option (web).
- Issuing from an EUR plan refused and consumes no number.
- Worker skips an EUR plan and still issues the others in the batch.
- Old EUR plan row still loads in the plan list.
- Mutation: change the validation to accept `EUR` again and see the test fail; remove the issuer check and see the e2e fail on the counter assertion.

## Part B: EUR cash lane (lane L2)

### Behaviour

Payment input (`POST /payments`, manual source only) gains:

- `currency` accepts `EUR` as well as `RSD`. `EUR` is accepted only when `BILLING_EUR_CASH=true`; otherwise `422 eur_cash_disabled`.
- `amountMinor` is the amount handed over, in the given currency (euro cents for EUR).
- `nbsRate`: a decimal string, required when `currency = 'EUR'`, refused when `RSD`. Format `^[0-9]{2,3}\.[0-9]{1,4}$` or a whole number, at most 4 decimals, no comma (the web form converts the comma). Accepted range 100.0000 to 140.0000 dinars per euro. The range is an API constant, wide enough for years of drift around the current rate (about 117) and narrow enough to catch a typed `11.72` or `1172`. The database CHECK is wider (50 to 300) so a rate change in the constant needs no migration.
- `nbsRateDate`: date, optional, defaults to `receivedOn`. Must not be after `receivedOn`. This records which day's NBS rate the operator used, so the accountant's answer to question b can be applied later without guessing.

Derived dinar amount, the rounding rule:

- `rsdMinor = floor((eurMinor * nbsRateE4 + 5000) / 10000)`, computed in `BigInt`. That is half up to the para: one euro cent at 117.5000 is 117.5 para and becomes 118.
- `nbsRateE4` is the rate times 10 000 as an integer (117.2000 becomes 1 172 000).
- The derived amount must be at least 1 and at most `MAX_AMOUNT`, and the euro amount is checked against `MAX_AMOUNT` first so the product cannot leave the safe range.

Storage (payment row after the lane):

- `currency = 'RSD'` and `amount_minor = rsdMinor`. Allocations, the invoice paid sum, the credit and the billing summary are untouched and read dinars only.
- New columns: `tendered_currency text` (`'EUR'` or null), `tendered_minor bigint`, `nbs_rate_e4 integer`, `nbs_rate_date date`.
- `note` gets one generated line appended in Serbian, after the operator's own note: "Gotovina 100,00 EUR po srednjem kursu NBS 117,2000 na dan 2026-12-10 = 11.720,00 RSD." The line is generated by the server, never read from the client, so it cannot disagree with the columns.

Rules that must hold:

- Ledger and credit stay in RSD. A pure-credit euro payment (no allocations) creates dinar credit.
- Reversal reverses the dinar payment as it is. It never recomputes from the rate. The reversal dialog shows the euro facts read-only.
- Audit event `payment.post` gains in `after`: `tenderedCurrency`, `tenderedMinor`, `nbsRateE4`, `nbsRateDate`, `derivedRsdMinor`. `payment.reverse` is unchanged. The audit scrubber drops object keys containing `token` or `secret`, and none of these do.
- Bank import: a statement line in EUR stays `unmatched`. `bank-match.ts` already returns no match when the line currency differs from the invoice currency, and invoices are now RSD only. `postBankLine` and `postExact` refuse a EUR line with `409 line_foreign_currency` and leave the line `unmatched` so it can be handled by hand later. No rate is guessed for a bank line.
- Duplicate guard: the one-minute duplicate check for pure-credit payments compares `tendered_minor`, `tendered_currency` and `nbs_rate_e4` as well, so the same euro cash typed twice is caught, and two euro payments with different rates are not.

### Feature flag

`BILLING_EUR_CASH`, strict `true` or `false`, default `false`. Parsed in `src/config.ts` next to the other billing variables.

- Off: the API refuses EUR payments, the web form hides the euro fields, and no new code path runs. The migration still applies (columns are nullable), so deploying the lane with the flag off changes nothing for users.
- On: the owner turns it on. The owner has decided that cash in euros is allowed and that we only record it. The accountant's answer to question (b) (which rate, which day, which document) is still outstanding. Until it arrives, `nbsRateDate` and the generated note keep the facts needed to correct a booking later.
- The web learns the flag from a field added to an existing authenticated config response (decide at implementation which endpoint; do not add an unauthenticated one).

### Task B1: Migration

- [ ] Step 1: New file `apps/admin-api/src/db/migrations/<next>_payment_eur_cash.sql`, opening comment: why the columns exist (tendered amount and rate kept next to the dinar amount) and why `payment.currency` stays RSD for these rows.
- [ ] Step 2: `ALTER TABLE payment ADD COLUMN IF NOT EXISTS` for the four columns, plus:
  - `CHECK ((tendered_currency IS NULL) = (tendered_minor IS NULL) AND (tendered_currency IS NULL) = (nbs_rate_e4 IS NULL) AND (tendered_currency IS NULL) = (nbs_rate_date IS NULL))`
  - `CHECK (tendered_currency IS NULL OR (tendered_currency = 'EUR' AND tendered_minor > 0 AND nbs_rate_e4 BETWEEN 500000 AND 3000000 AND currency = 'RSD' AND source = 'manual'))`
- [ ] Step 3: Append the journal entry as the previous migrations do. Add the columns to `schema.ts` if the payment table is declared there.
- [ ] Step 4: Test on a database that already holds posted payments: the migration applies, old rows have all four columns null, the CHECKs pass.

### Task B2: Parsing and the rounding function

Files: new `apps/admin-api/src/billing/eur-cash.ts` and `eur-cash.spec.ts`; `payments.service.ts`.

- [ ] Step 1: Failing unit tests for `parseNbsRate(string)` and `rsdFromEur(eurMinor, rateE4)`:
  - accepts `117.2`, `117.2000`, `117`; refuses `117,2`, `117.20001`, `0117.2`, `-1`, `1e2`, ``, `99.9999`, `140.0001`, `NaN`, a number type.
  - `rsdFromEur(10000, 1172000)` is `1172000` (100,00 EUR is 11.720,00 RSD).
  - Half-up boundary: `rsdFromEur(1, 1175000)` is `118`; `rsdFromEur(1, 1174999)` is `117`; `rsdFromEur(5, 1171000)` is `586` (585.5 rounds up).
  - Largest allowed euro amount at the highest rate stays below `Number.MAX_SAFE_INTEGER`, or the function throws a typed error that the service maps to 422 (decide which in the test; the rule is: never return an unsafe number).
- [ ] Step 2: Implement with `BigInt`. No `Math.round`, no `toFixed`.
- [ ] Step 3: Pass, commit.

### Task B3: Posting

Files: `payments.service.ts` (`create`, `BODY_FIELDS`), `payment-posting.ts` (`PostPaymentInput` manual branch, the insert, the `payment.post` audit).

- [ ] Step 1: Failing e2e in `apps/admin-api/test/payments.e2e-spec.ts` style:
  - flag off: EUR payment answers `422 eur_cash_disabled`, no row.
  - flag on, EUR with no `nbsRate`: 422. RSD with `nbsRate`: 422. Unknown extra field: 422 (strict body already).
  - EUR 100,00 at 117.2 posted against a dinar invoice of 11.720,00: payment row has `currency RSD`, `amount_minor 1172000`, tendered facts stored, allocation exact, invoice becomes `paid`, subscription extended once.
  - EUR payment smaller than the invoice: invoice stays `issued`, `paidMinor` equals the derived amount.
  - Pure credit euro payment: credit equals the derived dinar amount in the billing summary, in the RSD row.
  - The generated note line is present, comes from the server, and a client-sent line is not trusted (the client sends only its own `note`).
  - Audit row `payment.post` carries the five new fields.
- [ ] Step 2: Implement. The rate parse and derivation happen before the transaction. The posting code receives a ready dinar amount plus the tendered facts and does not know how they were derived.
- [ ] Step 3: Pass, commit.

### Task B4: Reversal

- [ ] Step 1: Failing e2e: reverse a euro payment, the invoice returns to `issued`, credit returns to zero, the payment keeps its euro facts, and the audit row for the reversal does not change shape. Reverse twice answers the existing conflict.
- [ ] Step 2: Make `reversePayment` and `PaymentsService.view` return the euro facts. No recomputation. Pass, commit.

### Task B5: Bank import foreign lines

- [ ] Step 1: Failing tests: import a CSV with a EUR line, the line is `unmatched` and has no suggestion even when its reference equals an open invoice reference. `POST` posting of that line answers `409 line_foreign_currency`. `postExact` reports the line under `failed` with that code and posts the RSD lines around it.
- [ ] Step 2: Implement in `postPayment` (bank branch) and `postExact`. Pass, commit.

### Task B6: Web payment form

Files: `apps/admin-web/components/PaymentDialog.tsx`, `ReversePaymentDialog.tsx`, `lib/schemas.ts`, `lib/money.ts`, tests beside them.

- [ ] Step 1: Failing Vitest tests:
  - With the flag off the dialog shows RSD only and no rate field.
  - With the flag on, choosing EUR shows "Kurs NBS" (text input, comma or dot accepted, sent as a dot string), "Datum kursa" (defaults to the received date), and a read-only preview line "= 11.720,00 RSD" computed with the same integer rule as the API (shared test vectors, not shared code).
  - The preview updates as the amount or the rate changes. An out-of-range rate shows the Serbian error and disables the submit button. Allocation inputs are in dinars and are checked against the preview.
  - Switching back to RSD clears the rate fields.
  - The reversal dialog shows the euro facts read-only.
- [ ] Step 2: Implement. Reuse `formatMoney`. Add the two fields to the payment response schema as nullable.
- [ ] Step 3: Pass, commit.

### Part B test list

- Unit: parse and rounding vectors (B2).
- E2E real Postgres: flag off and on; exact, partial and credit payments; reversal; foreign bank line; audit content.
- Concurrency (real Postgres, same style as `payment-concurrency.e2e-spec.ts`): two simultaneous identical euro cash payments with `force` unset, exactly one posts and the other answers `duplicate_payment`; two euro payments with different rates both post; two euro payments allocating to the same invoice both derive their amounts before locking, the invoice ends `paid` exactly once and the over-allocation guard rejects the loser; a euro payment racing a reversal of another payment on the same invoice keeps lock order (invoice rows first, then subscription).
- Rounding in SQL terms: after posting, `amount_minor = (tendered_minor * nbs_rate_e4 + 5000) / 10000` holds for every stored row (an e2e asserts this relation by query, not by calling the same TypeScript function).
- Mutation checks, each as separate mutate, test and restore commands:
  - change `+ 5000` to `+ 0` (floor) and see the boundary vector fail;
  - change `+ 5000` to `+ 9999` (ceil) and see `rsdFromEur(1, 1174999)` fail;
  - drop the `nbsRate required for EUR` check and see the 422 test fail;
  - make the flag check always pass and see the flag-off test fail;
  - remove the foreign-line refusal and see the `line_foreign_currency` test fail;
  - remove `tendered_minor` from the duplicate query and see the two-rates test fail;
  - remove the new fields from the audit call and see the audit test fail.
  If a mutation is refused by the environment, record "not mutation-verified (refused)" and cite the red run and the distinguishing fixture.

## Part C: Invoice policy (lane L1, after Part A)

### Task C1: Seller VAT mode and SEF mode

New variables, strict parse in `src/config.ts`, copied into the invoice at issue time:

- `BILLING_SELLER_VAT_STATUS`: `payer` or `non_payer`. Default `payer`.
  - `payer`: uses `BILLING_VAT_RATE_BP` (default 2000).
  - `non_payer`: VAT rate is forced to 0, and `BILLING_VAT_NOTE` is required (the process refuses to start without it). `BILLING_VAT_RATE_BP` set to anything but 0 together with `non_payer` stops the process.
  - The note text is the owner's to supply and the accountant's to confirm (question a). The code does not invent legal wording.
- `BILLING_SEF_MODE`: `off` or `on`. Default `off`.
- B16 becomes: `sef_status = 'pending'` only when SEF mode is `on` and the buyer is a legal entity with a PIB. Everything else is `not_applicable`. The seller VAT status does not decide it, because a non-payer registered as a voluntary SEF user is a valid setup.
- Tests: all four combinations of the two variables at issue time; a natural person or a buyer without PIB gets `not_applicable` even with SEF on; invalid values stop the process; a non-payer with SEF on issues at rate 0 with the note.
- Mutation: make the condition ignore the buyer type and see the natural-person test fail.

### Task C2: Gapless numbering stays, with a gap test

The counter row, incremented with `INSERT ... ON CONFLICT DO UPDATE` inside the invoice transaction, already gives numbers without gaps on rollback. Lane L1 adds the evidence, not a new mechanism.

- [ ] Add a real-Postgres test: 20 concurrent issues across different subscriptions, some forced to fail after the number is taken (inject a failing statement after the counter increment), and assert the committed numbers are exactly `1..k` with no hole.
- [ ] Add a test that a void keeps its number and that the next invoice does not reuse it.
- [ ] Mutation: allocate the number outside the transaction and see the gap test fail.
- [ ] Credit notes (L3) get their own counter and their own series, so nothing here changes when they arrive.

### Task C3: Issue on the 15th

- Setting: `BILLING_ISSUE_DAY`, integer 1 to 28, default 15.
- Rule in the worker selection: when a subscription's next `period_start` falls on the 1st of a month (Belgrade), it becomes eligible on `BILLING_ISSUE_DAY` of the month before, and stays eligible until issued. `BILLING_LEAD_DAYS` remains the rule for any other period start.
- `issue_date` stays today. `due_date` stays the later of today and the period start, so an invoice issued on the 15th is due on the 1st.
- Manual `POST /invoices` with `mode: next` is unaffected: the operator may issue earlier.
- Tests (with an injected clock or a database clock the e2e can set): on the 14th nothing is issued for a 1st-of-next-month period, on the 15th it is; a subscription that appears after the 15th is issued at the next hourly run; a period starting on the 17th follows `BILLING_LEAD_DAYS`; December to January rolls the year, and the number takes the year of the issue date.
- Open point: subscriptions drift off the 1st because of the month-end interval arithmetic described in `docs/billing.md`. Aligning subscriptions to the 1st is a separate change and is not part of this lane. Until it ships, the 15th rule fires only for subscriptions that already start on the 1st.

### Task C4: Client reference and payment code

Reference (poziv na broj) tied to the client:

- New `client.client_no`: integer, unique, from a sequence, assigned once and never reused. A migration backfills existing clients in creation order.
- New reference base, 13 digits: client number (6 digits, zero padded) + two-digit year + invoice sequence of the year (5 digits). Model 97 control number in front, so `invoice.reference` has 15 digits. The invoice number stays `YYYY-NNNNN`.
- The DB CHECK on `invoice.reference` changes from `^[0-9]{11}$` to `^([0-9]{11}|[0-9]{15})$`. Old invoices keep their 11-digit references and keep matching bank lines.
- `reference97.ts` takes the base as input, so the control-number code does not change. The two NBS vectors and the local regression value are re-derived and written into the spec.
- Bank matching: the payer's reference is matched on the full stored string as now. Add a second hint: a reference that starts with a known client number highlights the client even when the invoice part is wrong (suggestion only, never auto-posted).
- Tests: control number for new bases; two invoices of one client share the client part and differ in the rest; a reference with a transposed digit fails the control check; old 11-digit invoices still match; the `normaliseReference` heuristic still drops a leading `97` only when exactly the right number of digits remain (now 11 or 15).
- Open point: the exact layout (6+2+5) is a proposal. It must fit the 23-character limit and the owner may prefer a shorter client part.

Payment code:

- `BILLING_PAYMENT_CODE`: three digits, default `221`. The default is marked in `docs/billing.md` and in the PR as unconfirmed until the accountant answers question 4. The value is copied into the invoice (new column or inside the existing JSON used for payment instructions, decide at implementation) and printed where payment instructions are shown, and used as the `SF` tag whenever an IPS QR is generated.
- Tests: a value that is not three digits stops the process; the code appears in the instructions and in the QR text.

## Part D: Credit note (lane L3), outline

This lane gets its own detailed plan before work starts. The decisions it must keep:

- A credit note is its own document: table `credit_note`, own number series (own counter table, per year, gapless, shown with a prefix such as `KO-2026-00001`), a mandatory reference to the original invoice, an issue date, an amount, a reason, and its own SEF fields.
- It is created only for an invoice that is not `void` and that has already been sent to SEF (`sef_status = 'sent'`). Before that the existing void applies, as `docs/billing.md` describes.
- Amounts are positive in our tables and negative in the SEF document (category N, per the research file, from a secondary source).
- Effect on payments: a credit note lowers the invoice's open amount. If the invoice was already paid, the difference becomes client credit in dinars. The exact booking is a question for the accountant and is listed below.
- Overlap: `payments.service.ts` summary SQL, `invoices.service.ts` void rules.

## Review Focus

1. The operator types the rate with a comma, or types 11.72 instead of 117.2. They expect a clear Serbian message and no booking. Pinned by B2 parsing tests and the B6 form tests.
2. Two operators enter the same euro cash twice. They expect the second to be stopped. Pinned by the duplicate test with `tendered_minor` in the key.
3. A reversal days later when the rate has moved. They expect the dinar amount of the original booking back, not a new conversion. Pinned by B4.
4. The flag is off in one environment and on in another, and the database has euro payments. Reads must keep working with the flag off. Pinned by a test that lists payments with the flag off.
5. A non-payer seller with SEF on. They expect a rate-0 invoice with the note and a SEF record. Pinned by C1.

## Open questions

1. Accountant question (b): which rate, which day, and which document for euro cash. The owner turns the flag on on his own decision. If the accountant names a different rate day than `receivedOn`, the operator workflow changes (the default of `nbsRateDate`), not the schema.
2. Is the euro cash booked in our system the whole story, or does the accountant need a receipt number field on the payment? Not built.
3. Credit note on a paid invoice: refund, credit, or both? Decide with the accountant before L3 starts.
4. Credit note: full invoice only, or partial amounts? Proposal: partial amounts, because a correction of one line is likely.
5. Client reference layout (6+2+5) and the client number backfill order.
6. Whether the web may learn `BILLING_EUR_CASH` from an existing config response, and which one.
7. Four lanes were requested and three were described (L1 invoice policy, L2 EUR cash, L3 credit note). This document lists L4 as the real SEF adapter placeholder. Replace it if the fourth lane was meant to be something else.
8. Subscription alignment to the 1st of the month, needed for the 15th rule to cover every subscription.
9. Unit price in the SEF document is RSD under the April 2026 rulebook (secondary source) when any part of payment is in dinars. All our invoices are RSD, so this is satisfied, but the real adapter should re-check the gazette text.
