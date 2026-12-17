'use client';

import { Suspense, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams, useParams } from 'next/navigation';
import { BankLinePostDialog } from '@/components/BankLinePostDialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { fetchSuggestedLines, useBankLineActions, useBankLines, type BankLineStatusFilter } from '@/hooks/useBankImports';
import { useMe } from '@/hooks/useMe';
import { formatDate } from '@/lib/format';
import { formatMoney } from '@/lib/money';
import { can } from '@/lib/permissions';
import type { BankLine, PostExactResult } from '@/lib/schemas';

const FILTERS: [BankLineStatusFilter, string][] = [
  ['', 'Sve'],
  ['suggested', 'Predlog'],
  ['unmatched', 'Nepovezana'],
  ['posted', 'Proknjižena'],
  ['ignored', 'Zanemarena'],
  ['duplicate', 'Duplikat'],
];

// Codes post-exact can return for one line; anything else is shown as received.
const FAILURE_LABEL: Record<string, string> = {
  line_not_open: 'Stavka više nije otvorena',
  over_allocation: 'Raspodela je veća od otvorenog iznosa',
  currency_mismatch: 'Valuta se ne poklapa',
  client_mismatch: 'Faktura pripada drugom klijentu',
  invoice_not_open: 'Faktura je stornirana',
  invoice_not_found: 'Faktura nije pronađena',
  client_not_found: 'Klijent nije pronađen',
  internal_error: 'Greška na serveru',
};

const stavki = (n: number) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'stavka' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'stavke' : 'stavki'}`;

const isOpen = (l: BankLine) => l.status === 'unmatched' || l.status === 'suggested';

function LineList({ importId, status }: { importId: string; status: BankLineStatusFilter }) {
  const { data: me } = useMe();
  const actions = useBankLineActions(importId);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useBankLines(importId, status, cursor);
  const [posting, setPosting] = useState<BankLine | null>(null);
  const [ignoring, setIgnoring] = useState<BankLine | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [exact, setExact] = useState<PostExactResult | null>(null);
  const [exactPending, setExactPending] = useState(false);
  const [checking, setChecking] = useState(false);
  // The exact lines of the WHOLE import, read when the operator asks to post them; the page on screen shows only some.
  const [exactLines, setExactLines] = useState<BankLine[] | null>(null);
  const seenExact = useRef(new Map<string, number>());
  const [posted, setPosted] = useState<{ periodElapsed: boolean } | null>(null);
  const mayWrite = can(me, 'invoice.write');
  const lines = data?.items ?? [];

  async function reviewExact() {
    if (checking) return;
    setChecking(true);
    setNotice(null);
    setExact(null);
    try {
      const exactOnes = (await fetchSuggestedLines(importId)).filter((l) => l.matchExact);
      for (const l of exactOnes) seenExact.current.set(l.id, l.lineNo);
      if (exactOnes.length === 0) setNotice('Ovaj izvod nema stavki sa tačnim iznosom.');
      else setExactLines(exactOnes);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Stavke nisu učitane.');
    } finally {
      setChecking(false);
    }
  }

  async function postExact() {
    if (exactPending) return;
    setExactPending(true);
    setNotice(null);
    // The server posts at most 500 lines per call and hands back where to continue.
    const total: PostExactResult = { posted: 0, failed: [], next: null };
    try {
      let after: number | undefined;
      do {
        const part = await actions.postExact(after);
        total.posted += part.posted;
        total.failed.push(...part.failed);
        after = part.next ?? undefined;
      } while (after !== undefined);
    } catch (err) {
      setNotice(`${err instanceof Error ? err.message : 'Knjiženje nije uspelo.'}${total.posted > 0 ? ` Do prekida je proknjiženo: ${total.posted}.` : ''}`);
    } finally {
      if (total.posted > 0 || total.failed.length > 0) setExact(total);
      setExactPending(false);
      setExactLines(null);
    }
  }

  const totals = new Map<string, number>();
  for (const l of exactLines ?? []) totals.set(l.currency, (totals.get(l.currency) ?? 0) + l.amountMinor);

  async function ignore(line: BankLine) {
    try {
      await actions.ignore(line.id);
      setNotice(null);
      setPosted(null);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Stavka nije zanemarena.');
    }
    setIgnoring(null);
  }

  const lineNo = (id: string) => lines.find((l) => l.id === id)?.lineNo ?? seenExact.current.get(id);

  return (
    <div className="space-y-4">
      {mayWrite && (
        <div className="toolbar">
          <button type="button" onClick={() => void reviewExact()} disabled={checking || exactPending} className="btn-glass-primary">
            Proknjiži sve tačne
          </button>
        </div>
      )}
      {posted && (
        <div role="status" className="notice notice-ok">
          <p>Stavka je proknjižena.</p>
          {posted.periodElapsed && <p>Plaćeni period je već istekao; izdajte fakturu za obnovu.</p>}
        </div>
      )}
      {notice && (
        <p role="alert" className="notice notice-danger">
          {notice}
        </p>
      )}
      {exact && (
        <div role="status" className="notice notice-ok">
          <p>{`Proknjiženo: ${exact.posted}`}</p>
          {exact.failed.length > 0 && (
            <ul>
              {exact.failed.map((f) => (
                <li key={f.lineId}>{`Stavka ${lineNo(f.lineId) ?? f.lineId}: ${FAILURE_LABEL[f.code] ?? f.code}`}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <GlassCard className="table-card">
        <DataState
          isLoading={isLoading}
          error={error}
          isEmpty={lines.length === 0}
          emptyMessage="Nema stavki za izabrani filter."
          onRetry={() => void refetch()}
        >
          <div className="data-scroll">
            <table className="data-table" aria-label="Stavke izvoda">
              <thead>
                <tr>
                  <th scope="col">Red</th>
                  <th scope="col">Datum</th>
                  <th scope="col" className="text-right">Iznos</th>
                  <th scope="col">Uplatilac</th>
                  <th scope="col">Poziv na broj</th>
                  <th scope="col">Svrha</th>
                  <th scope="col">Status</th>
                  <th scope="col">Predlog</th>
                  {mayWrite && <th scope="col">Radnje</th>}
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.id}>
                    <td>{l.lineNo}</td>
                    <td>{formatDate(l.bookedOn)}</td>
                    <td className="text-right tabular-nums">{formatMoney(l.amountMinor, l.currency)}</td>
                    <td>
                      <div>{l.payerName || '—'}</div>
                      <div className="text-xs text-soft">{l.payerAccount}</div>
                    </td>
                    <td>{l.reference || '—'}</td>
                    <td>{l.purpose || '—'}</td>
                    <td>
                      <StatusBadge status={l.status} />
                    </td>
                    <td>
                      {l.suggestedInvoice ? (
                        <div>
                          <Link href={`/invoices/${l.suggestedInvoice.id}`} className="link-accent">
                            {l.suggestedInvoice.number}
                          </Link>
                          <div>{l.suggestedInvoice.clientName}</div>
                          <div className="text-xs text-soft">
                            {l.matchExact ? 'tačan iznos' : `otvoreno ${formatMoney(l.suggestedInvoice.openMinor, l.currency)}`}
                          </div>
                        </div>
                      ) : l.paymentId ? (
                        <Link href={`/payments/${l.paymentId}`} className="link-accent">
                          Uplata
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>
                    {mayWrite && (
                      <td>
                        {isOpen(l) && (
                          <div className="flex gap-2">
                            <button type="button" onClick={() => setPosting(l)} className="btn-glass btn-sm">
                              Proknjiži
                            </button>
                            <button type="button" onClick={() => setIgnoring(l)} className="btn-glass btn-sm">
                              Zanemari
                            </button>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </DataState>
        <Pagination
          label="Stavke izvoda"
          nextCursor={data?.nextCursor ?? null}
          canGoBack={cursors.length > 1}
          isFetching={isFetching}
          onNext={(next) => setCursors((c) => [...c, next])}
          onPrevious={() => setCursors((c) => c.slice(0, -1))}
        />
      </GlassCard>
      {posting && (
        <BankLinePostDialog
          importId={importId}
          line={posting}
          onClose={() => setPosting(null)}
          onPosted={(p) => {
            setPosting(null);
            setExact(null);
            setNotice(null);
            setPosted({ periodElapsed: p.periodElapsed === true });
          }}
        />
      )}
      <ConfirmDialog
        open={exactLines !== null}
        title="Proknjiži sve tačne"
        message={
          <>
            <p>
              {`Proknjižiće se ${stavki(exactLines?.length ?? 0)} ovog izvoda, ukupno ${[...totals].map(([cur, minor]) => formatMoney(minor, cur as BankLine['currency'])).join(' i ')}.`}
            </p>
            {(exactLines?.length ?? 0) > 500 && <p>Izvod ima više od 500 tačnih stavki, pa se knjiži u koracima po 500.</p>}
            <p>Svako knjiženje produžava pretplatu. Poništavanje uplate kasnije ne vraća produženi period.</p>
          </>
        }
        confirmLabel="Proknjiži sve"
        onConfirm={postExact}
        onCancel={() => setExactLines(null)}
      />
      <ConfirmDialog
        open={ignoring !== null}
        title="Zanemari stavku"
        message="Zanemarena stavka se više ne nudi za knjiženje."
        confirmLabel="Potvrdi"
        onConfirm={() => (ignoring ? ignore(ignoring) : undefined)}
        onCancel={() => setIgnoring(null)}
      />
    </div>
  );
}

function BankImportView() {
  const { id } = useParams<{ id: string }>();
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const raw = params.get('status');
  const status = (FILTERS.some(([v]) => v === raw) ? raw : '') as BankLineStatusFilter;

  return (
    <div className="space-y-4">
      <div className="toolbar">
        <Link href="/bank-imports" className="btn-glass btn-sm">
          Svi izvodi
        </Link>
        <label className="text-sm">
          <span className="field-label">Status</span>
          <select
            value={status}
            onChange={(e) => router.replace(e.target.value ? `${pathname}?status=${e.target.value}` : pathname)}
            className="glass-input glass-input-inline"
          >
            {FILTERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <LineList key={status} importId={id} status={status} />
    </div>
  );
}

export default function BankImportDetailPage() {
  return (
    <div className="page">
      <h1 className="page-title-sr">Stavke izvoda</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <BankImportView />
      </Suspense>
    </div>
  );
}
