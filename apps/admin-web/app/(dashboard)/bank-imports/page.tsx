'use client';

import { useState } from 'react';
import Link from 'next/link';
import { BankImportUpload } from '@/components/BankImportUpload';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import { GlassCard } from '@/components/glass/GlassCard';
import { useBankImports } from '@/hooks/useBankImports';
import { useMe } from '@/hooks/useMe';
import { formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';

function ImportList() {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useBankImports(cursor);

  return (
    <GlassCard className="table-card">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Još nema uvezenih izvoda."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table" aria-label="Uvezeni izvodi">
              <thead>
                <tr>
                  <th scope="col">Datoteka</th>
                  <th scope="col">Uvezeno</th>
                  <th scope="col" className="text-right">Stavki</th>
                  <th scope="col" className="text-right">Uplata</th>
                  <th scope="col" className="text-right">Predlog</th>
                  <th scope="col" className="text-right">Nepovezano</th>
                  <th scope="col" className="text-right">Proknjiženo</th>
                  <th scope="col" className="text-right">Zanemareno</th>
                  <th scope="col" className="text-right">Duplikati</th>
                  <th scope="col" className="text-right">Zaduženja</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((i) => (
                  <tr key={i.id}>
                    <td>
                      <Link href={`/bank-imports/${i.id}`} className="link-accent">
                        {i.filename}
                      </Link>
                    </td>
                    <td>{formatDateTime(i.createdAt)}</td>
                    <td className="text-right tabular-nums">{i.lineCount}</td>
                    <td className="text-right tabular-nums">{i.creditCount}</td>
                    <td className="text-right tabular-nums">{i.suggested}</td>
                    <td className="text-right tabular-nums">{i.unmatched}</td>
                    <td className="text-right tabular-nums">{i.posted}</td>
                    <td className="text-right tabular-nums">{i.ignored}</td>
                    <td className="text-right tabular-nums">{i.duplicates}</td>
                    <td className="text-right tabular-nums">{i.skippedDebits}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Uvezeni izvodi"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </GlassCard>
  );
}

export default function BankImportsPage() {
  const { data: me } = useMe();
  return (
    <div className="page space-y-4">
      <h1 className="page-title-sr">Uvoz izvoda</h1>
      {can(me, 'invoice.write') && (
        <GlassCard className="card-pad space-y-3">
          <BankImportUpload />
          <p className="text-sm text-soft">
            Očekivani format je CSV u UTF-8, prvi red su nazivi kolona, razdvajač je tačka-zarez ili zarez. Kolone: datum, iznos, valuta, uplatilac,
            racun, poziv_na_broj, svrha i, po želji, id_transakcije. Najviše 512 KiB i 5000 redova. Opis formata je u dokumentu docs/admin-api.md
            (odeljak o uvozu izvoda).
          </p>
        </GlassCard>
      )}
      <ImportList />
    </div>
  );
}
