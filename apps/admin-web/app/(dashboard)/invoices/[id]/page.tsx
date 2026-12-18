'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { CreditNoteDialog } from '@/components/CreditNoteDialog';
import DataState from '@/components/DataState';
import StatusBadge from '@/components/StatusBadge';
import { VoidInvoiceDialog } from '@/components/VoidInvoiceDialog';
import { GlassCard } from '@/components/glass/GlassCard';
import { REFERENCE_MODEL, formatReference, useInvoice, useRetryDelivery } from '@/hooks/useInvoices';
import { useMe } from '@/hooks/useMe';
import { copyText } from '@/lib/clipboard';
import { formatDate, formatDateTime } from '@/lib/format';
import { formatMoney } from '@/lib/money';
import { can } from '@/lib/permissions';
import type { InvoiceDetail } from '@/lib/schemas';
import { deliveryErrorLabel } from '@/lib/status-labels';

const PARTY_LABELS: Record<string, string> = {
  name: 'Naziv',
  legalName: 'Pravno lice',
  pib: 'PIB',
  mb: 'Matični broj',
  registrationNumber: 'Matični broj',
  address: 'Adresa',
  account: 'Račun',
  email: 'E-pošta',
};

// The server refuses a void in the same cases (B11); hiding the button only saves the operator a round trip.
const VOIDABLE_SEF = ['not_applicable', 'pending', 'failed'];

/** Basis points as a Serbian percentage: 2000 -> `20 %`, 1050 -> `10,5 %`. */
const percent = (bp: number) => `${String(bp / 100).replace('.', ',')} %`;

function Party({ title, data }: { title: string; data: Record<string, unknown> }) {
  // Only keys with a label are shown; an unknown key would print its raw name.
  const entries = Object.entries(data).filter(([k, v]) => k in PARTY_LABELS && (typeof v === 'string' || typeof v === 'number'));
  return (
    <GlassCard as="section" className="card-pad" aria-label={title}>
      <h2 className="card-title">{title}</h2>
      <dl className="detail-list">
        {entries.map(([k, v]) => (
          <div key={k}>
            <dt>{PARTY_LABELS[k] ?? k}</dt>
            <dd>{String(v)}</dd>
          </div>
        ))}
      </dl>
    </GlassCard>
  );
}

function Delivery({ invoice, canRetry }: { invoice: InvoiceDetail; canRetry: boolean }) {
  const retry = useRetryDelivery(invoice.id);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<'sef' | 'pdf' | 'email' | null>(null);
  // A ref, not the mutation's pending flag: the second click of a double click lands before React renders it.
  const inFlight = useRef(false);
  const channels: { key: 'sef' | 'pdf' | 'email'; name: string; status: string; error: string | null }[] = [
    { key: 'sef', name: 'SEF', status: invoice.sefStatus, error: invoice.sefError },
    { key: 'pdf', name: 'PDF', status: invoice.pdfStatus, error: invoice.pdfError },
    { key: 'email', name: 'E-pošta', status: invoice.emailStatus, error: invoice.emailError },
  ];

  async function run(channel: 'sef' | 'pdf' | 'email', confirmDuplicateRisk = false) {
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    try {
      await retry.mutateAsync({ channel, ...(confirmDuplicateRisk ? { confirmDuplicateRisk: true as const } : {}) });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Slanje nije uspelo.');
    } finally {
      inFlight.current = false;
    }
  }

  // When the outcome of the last attempt is unknown the provider may already hold the invoice; ask before sending again.
  const start = (c: (typeof channels)[number]) => (c.error === 'outcome_unknown' ? setWarning(c.key) : void run(c.key));
  const warned = channels.find((c) => c.key === warning);

  return (
    <GlassCard as="section" className="card-pad" aria-label="Isporuka">
      <h2 className="card-title">Isporuka</h2>
      <div className="data-scroll">
        <table aria-label="Kanali isporuke" className="data-table">
          <thead>
            <tr>
              <th scope="col">Kanal</th>
              <th scope="col">Status</th>
              <th scope="col">Greška</th>
              <th scope="col">
                <span className="sr-only">Akcije</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {channels.map((c) => (
              <tr key={c.key}>
                <td className="font-medium">{c.name}</td>
                <td>
                  <StatusBadge status={c.status} />
                </td>
                <td>{c.error ? deliveryErrorLabel(c.error, c.key) : '—'}</td>
                <td>
                  {canRetry && invoice.status !== 'void' && c.status === 'failed' && (
                    <button
                      type="button"
                      className="btn-glass btn-sm"
                      disabled={retry.isPending}
                      aria-label={`Pošalji ponovo: ${c.name}`}
                      onClick={() => start(c)}
                    >
                      Pošalji ponovo
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {error && (
        <p role="alert" className="notice notice-danger">
          {error}
        </p>
      )}
      <ConfirmDialog
        open={warned !== undefined}
        title={`Ponovno slanje: ${warned?.name ?? ''}`}
        message={
          <p>
            Ishod prethodnog slanja nije poznat: {warned?.name ?? 'primalac'} možda već ima ovu fakturu. Ako je pošaljete ponovo, može nastati
            duplikat. Prvo proverite u {warned?.name ?? 'sistemu primaoca'}, pa potvrdite samo ako fakture tamo nema.
          </p>
        }
        confirmLabel="Pošalji ipak"
        onConfirm={async () => {
          if (warned) await run(warned.key, true);
          setWarning(null);
        }}
        onCancel={() => setWarning(null)}
      />
    </GlassCard>
  );
}

function InvoiceBody({ invoice }: { invoice: InvoiceDetail }) {
  const { data: me } = useMe();
  const [voiding, setVoiding] = useState(false);
  const [crediting, setCrediting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [lockedMessage, setLockedMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState<{ which: 'model' | 'reference'; ok: boolean } | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  const canWrite = can(me, 'invoice.write');
  const mayVoid =
    canWrite && invoice.status === 'issued' && VOIDABLE_SEF.includes(invoice.sefStatus) && invoice.paidMinor === 0 && invoice.creditedMinor === 0;
  // What a credit note may still take off; the server holds the real cap (and only RSD invoices get one for now).
  const creditable = invoice.currency === 'RSD' && (invoice.status === 'issued' || invoice.status === 'paid') ? invoice.totalMinor - invoice.creditedMinor : 0;
  const mayCredit = canWrite && creditable > 0;
  const money = (m: number) => formatMoney(m, invoice.currency);
  const reference = formatReference(invoice.reference);
  const ratePercent = percent(invoice.vatRateBp).replace(' %', '');
  const open = invoice.status === 'credited' ? 0 : Math.max(invoice.totalMinor - invoice.creditedMinor - invoice.paidMinor, 0);

  async function copy(which: 'model' | 'reference', text: string) {
    const ok = await copyText(text);
    setCopied({ which, ok });
    clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(null), 2000);
  }
  // Always mounted so screen readers announce the text change; only the row that was copied shows text.
  const copyStatus = (which: 'model' | 'reference') => (
    <span role="status">{copied?.which === which ? (copied.ok ? 'Kopirano' : 'Kopiranje nije uspelo') : ''}</span>
  );

  return (
    <>
      <div className="page-head">
        <div className="flex items-center gap-3">
          <h1 className="page-title">Faktura {invoice.number}</h1>
          <StatusBadge status={invoice.status} />
          {invoice.overdue && <StatusBadge status="overdue" />}
          <span className="tabular font-medium">{money(invoice.totalMinor)}</span>
        </div>
        <div className="flex items-center gap-3">
          <Link href={`/clients/${invoice.clientId}`} className="text-sm link-accent">
            {invoice.clientName}
          </Link>
          {canWrite && invoice.status === 'issued' && (
            <Link
              href={`/payments?new=1&clientId=${encodeURIComponent(invoice.clientId)}&invoiceId=${encodeURIComponent(invoice.id)}`}
              className="btn-glass-primary btn-sm"
            >
              Evidentiraj uplatu
            </Link>
          )}
          {mayCredit && (
            <button type="button" onClick={() => setCrediting(true)} className="btn-glass btn-sm">
              Izdaj knjižno odobrenje
            </button>
          )}
          {mayVoid && (
            <button type="button" onClick={() => setVoiding(true)} className="btn-glass btn-glass-outline-danger btn-sm">
              Storniraj
            </button>
          )}
        </div>
      </div>
      {notice && (
        <p role="status" className="notice notice-info">
          {notice}
        </p>
      )}
      {lockedMessage && (
        <div role="alert" className="notice notice-danger">
          <p>{lockedMessage}</p>
          {mayCredit && (
            <button type="button" onClick={() => setCrediting(true)} className="btn-glass btn-sm">
              Izdaj knjižno odobrenje
            </button>
          )}
        </div>
      )}
      {invoice.status === 'void' && (
        <p className="notice notice-warn">
          Stornirana {formatDateTime(invoice.voidedAt)}. Razlog: {invoice.voidReason ?? '—'}
        </p>
      )}

      <GlassCard as="section" className="card-pad" aria-label="Osnovni podaci">
        <dl className="detail-list sm:grid-cols-3">
          <div>
            <dt>Period</dt>
            <dd>
              {formatDate(invoice.periodStart)} – {formatDate(invoice.periodEnd)}
            </dd>
          </div>
          <div>
            <dt>Izdata</dt>
            <dd>{formatDate(invoice.issueDate)}</dd>
          </div>
          <div>
            <dt>Dospeva</dt>
            <dd>{formatDate(invoice.dueDate)}</dd>
          </div>
          <div>
            <dt>Model</dt>
            <dd className="flex items-center gap-2">
              <span className="tabular">{REFERENCE_MODEL}</span>
              <button type="button" className="btn-glass btn-sm" onClick={() => void copy('model', REFERENCE_MODEL)} aria-label="Kopiraj model">
                Kopiraj
              </button>
              {copyStatus('model')}
            </dd>
          </div>
          {typeof invoice.seller.paymentCode === 'string' && (
            <div>
              <dt>Šifra plaćanja</dt>
              <dd className="tabular">{invoice.seller.paymentCode}</dd>
            </div>
          )}
          <div>
            <dt>Poziv na broj</dt>
            <dd className="flex items-center gap-2">
              <span className="tabular">{reference}</span>
              <button type="button" className="btn-glass btn-sm" onClick={() => void copy('reference', reference)} aria-label="Kopiraj poziv na broj">
                Kopiraj
              </button>
              {copyStatus('reference')}
            </dd>
            <dd className="text-sm text-soft">
              Na nalogu za uplatu upišite {REFERENCE_MODEL} u polje „model“, a {reference} u polje „poziv na broj“.
            </dd>
          </div>
          <div>
            <dt>Proizvod</dt>
            <dd>{invoice.productKey}</dd>
          </div>
          <div>
            <dt>Pretplata</dt>
            <dd>
              <Link href={`/subscriptions/${invoice.subscriptionId}`} className="link-accent">
                Otvori pretplatu
              </Link>
            </dd>
          </div>
        </dl>
      </GlassCard>

      <div className="grid gap-4 sm:grid-cols-2">
        <Party title="Izdavalac" data={invoice.seller} />
        <Party title="Kupac" data={invoice.buyer} />
      </div>

      <GlassCard as="section" className="card-pad" aria-label="Stavke">
        <h2 className="card-title">Stavke</h2>
        <div className="data-scroll">
          <table aria-label="Stavke fakture" className="data-table">
            <thead>
              <tr>
                <th scope="col">Opis</th>
                <th scope="col" className="num">
                  Količina
                </th>
                <th scope="col" className="num">
                  Cena
                </th>
                <th scope="col" className="num">
                  Osnovica
                </th>
              </tr>
            </thead>
            <tbody>
              {invoice.lines.map((l) => (
                <tr key={l.position}>
                  <td>{l.description}</td>
                  <td className="num tabular">{l.quantity}</td>
                  <td className="num tabular">{money(l.unitPriceMinor)}</td>
                  <td className="num tabular">{money(l.netMinor)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </GlassCard>

      <GlassCard as="section" className="card-pad" aria-label="Iznosi">
        <dl className="detail-list sm:grid-cols-6">
          <div>
            <dt>Osnovica</dt>
            <dd className="tabular">{money(invoice.netMinor)}</dd>
          </div>
          <div>
            <dt>PDV ({ratePercent} %)</dt>
            <dd className="tabular">{money(invoice.vatMinor)}</dd>
          </div>
          <div>
            <dt>Ukupno</dt>
            <dd className="tabular font-medium">{money(invoice.totalMinor)}</dd>
          </div>
          <div>
            <dt>Plaćeno</dt>
            <dd className="tabular" data-field="placeno">
              {money(invoice.paidMinor)}
            </dd>
          </div>
          <div>
            <dt>Odobreno</dt>
            <dd className="tabular" data-field="odobreno">
              {money(invoice.creditedMinor)}
            </dd>
          </div>
          <div>
            <dt>Preostalo</dt>
            <dd className="tabular" data-field="preostalo">
              {money(open)}
            </dd>
          </div>
        </dl>
        {invoice.vatNote && <p className="table-note">{invoice.vatNote}</p>}
      </GlassCard>

      <Delivery invoice={invoice} canRetry={canWrite} />

      <GlassCard as="section" className="card-pad" aria-label="Uplate">
        <h2 className="card-title">Uplate</h2>
        {invoice.allocations.length === 0 ? (
          <p className="text-sm text-soft">Nema raspoređenih uplata.</p>
        ) : (
          <div className="data-scroll">
            <table aria-label="Raspoređene uplate" className="data-table">
              <thead>
                <tr>
                  <th scope="col">Uplata</th>
                  <th scope="col" className="num">
                    Iznos
                  </th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {invoice.allocations.map((a) => (
                  <tr key={a.paymentId}>
                    <td>
                      <Link href={`/payments/${a.paymentId}`} className="link-accent">
                        {formatDate(a.receivedOn)}
                      </Link>
                    </td>
                    <td className="num tabular">{money(a.amountMinor)}</td>
                    <td>
                      <StatusBadge status={a.paymentStatus} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      <GlassCard as="section" className="card-pad" aria-label="Knjižna odobrenja">
        <h2 className="card-title">Knjižna odobrenja</h2>
        {invoice.creditNotes.length === 0 ? (
          <p className="text-sm text-soft">Nema knjižnih odobrenja.</p>
        ) : (
          <div className="data-scroll">
            <table aria-label="Knjižna odobrenja fakture" className="data-table">
              <thead>
                <tr>
                  <th scope="col">Broj</th>
                  <th scope="col">Datum</th>
                  <th scope="col" className="num">
                    Osnovica
                  </th>
                  <th scope="col" className="num">
                    PDV
                  </th>
                  <th scope="col" className="num">
                    Stopa
                  </th>
                  <th scope="col" className="num">
                    Ukupno
                  </th>
                  <th scope="col">Razlog</th>
                  <th scope="col">SEF</th>
                  <th scope="col">Greška</th>
                </tr>
              </thead>
              <tbody>
                {invoice.creditNotes.map((n) => (
                  <tr key={n.id}>
                    <td className="tabular">{n.number}</td>
                    <td>{formatDate(n.createdAt)}</td>
                    <td className="num tabular" data-field="osnovica">
                      {money(n.netMinor)}
                    </td>
                    <td className="num tabular" data-field="pdv">
                      {money(n.vatMinor)}
                    </td>
                    <td className="num tabular" data-field="stopa">
                      {percent(n.vatRateBp)}
                    </td>
                    <td className="num tabular font-medium" data-field="ukupno">
                      {money(n.amountMinor)}
                    </td>
                    <td>{n.reason}</td>
                    <td>
                      <StatusBadge status={n.sefStatus} />
                    </td>
                    <td>{n.sefError ? deliveryErrorLabel(n.sefError, 'sef') : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {invoice.creditNotes.length > 0 && <p className="table-note">PDV na odobrenju je srazmeran PDV-u fakture. Iznosi su u dinarima.</p>}
      </GlassCard>

      <GlassCard as="section" className="card-pad" aria-label="Podsetnici">
        <h2 className="card-title">Podsetnici</h2>
        {invoice.notices.length === 0 ? (
          <p className="text-sm text-soft">Nijedan podsetnik nije poslat.</p>
        ) : (
          <ul className="text-sm">
            {invoice.notices.map((n) => (
              <li key={`${n.kind}-${n.day}`}>
                {formatDate(n.day)} · Podsetnik · {n.error ? deliveryErrorLabel(n.error, 'reminder') : 'Poslat'}
              </li>
            ))}
          </ul>
        )}
      </GlassCard>

      <VoidInvoiceDialog
        invoiceId={invoice.id}
        open={voiding}
        onClose={() => setVoiding(false)}
        onDone={() => setNotice('Faktura je stornirana.')}
        onLocked={setLockedMessage}
      />
      <CreditNoteDialog
        invoiceId={invoice.id}
        maxMinor={creditable}
        open={crediting}
        onClose={() => setCrediting(false)}
        onDone={(number) => {
          setLockedMessage(null);
          setNotice(`Knjižno odobrenje ${number} je izdato.`);
        }}
      />
    </>
  );
}

export default function InvoiceDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error, refetch } = useInvoice(id);

  return (
    <div className="page">
      {/* The invoice's own h1 exists only once loaded; until then, and on error, a hidden one keeps the outline. */}
      {!data && <h1 className="page-title-sr">Faktura</h1>}
      <DataState isLoading={isLoading} error={error} isEmpty={!data} emptyMessage="Faktura nije pronađena." onRetry={() => void refetch()}>
        {data && <InvoiceBody invoice={data} />}
      </DataState>
    </div>
  );
}
