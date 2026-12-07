'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams, useParams } from 'next/navigation';
import { BankLinePostDialog } from '@/components/BankLinePostDialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { useBankLineActions, useBankLines, type BankLineStatusFilter } from '@/hooks/useBankImports';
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
};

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
  const mayWrite = can(me, 'invoice.write');
  const lines = data?.items ?? [];
  const exactCount = lines.filter((l) => l.status === 'suggested' && l.matchExact).length;

  async function postExact() {
    if (exactPending) return;
    setExactPending(true);
    setNotice(null);
    try {
      setExact(await actions.postExact());
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Knjiženje nije uspelo.');
    } finally {
      setExactPending(false);
    }
  }

  async function ignore(line: BankLine) {
    try {
      await actions.ignore(line.id);
      setNotice(null);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Stavka nije zanemarena.');
    }
    setIgnoring(null);
  }

  const lineNo = (id: string) => lines.find((l) => l.id === id)?.lineNo;

  return (
    <div className="space-y-4">
      {mayWrite && exactCount > 0 && (
        <div className="toolbar">
          <button type="button" onClick={() => void postExact()} disabled={exactPending} className="btn-glass-primary">
            {`Proknjiži sve tačne (${exactCount})`}
          </button>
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
            if (p.periodElapsed) setNotice('Plaćeni period je već istekao; izdajte fakturu za obnovu.');
          }}
        />
      )}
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
