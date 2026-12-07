'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import DataState from '@/components/DataState';
import { GlassCard } from '@/components/glass/GlassCard';
import { useCrashReport } from '@/hooks/useCrashReports';
import { formatDateTime } from '@/lib/format';
import type { CrashReportDetail } from '@/lib/schemas';

function CrashBody({ report }: { report: CrashReportDetail }) {
  const fields: Array<[string, string]> = [
    ['Vreme pada', formatDateTime(report.occurredAt)],
    ['Primljeno', formatDateTime(report.receivedAt)],
    ['Proizvod', report.product],
    ['Verzija', report.version],
    ['Klijent', report.clientName],
  ];
  return (
    <>
      <div className="page-head">
        <h1 className="page-title">Prijava pada</h1>
        <Link href={`/installations/${report.installationId}`} className="text-sm link-accent">
          {report.installationName}
        </Link>
      </div>
      <GlassCard as="section" className="card-pad">
        <dl className="detail-list sm:grid-cols-3">
          {fields.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd className="font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      </GlassCard>
      {/* Message, stack and context come from an installation: React renders them as text, never as HTML. */}
      <GlassCard as="section" className="card-pad">
        <h2 className="card-title">Poruka</h2>
        <p className="whitespace-pre-wrap break-words text-sm">{report.message}</p>
      </GlassCard>
      <GlassCard as="section" className="card-pad">
        <h2 className="card-title">Stek</h2>
        {report.stack ? (
          <pre className="overflow-x-auto text-xs">{report.stack}</pre>
        ) : (
          <p className="text-sm text-soft">Prijava nema stek.</p>
        )}
      </GlassCard>
      <GlassCard as="section" className="card-pad">
        <h2 className="card-title">Kontekst</h2>
        <pre className="overflow-x-auto text-xs">{JSON.stringify(report.context, null, 2)}</pre>
      </GlassCard>
    </>
  );
}

export default function CrashReportPage() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error, refetch } = useCrashReport(id);
  return (
    <div className="page">
      {!data && <h1 className="page-title-sr">Prijava pada</h1>}
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data}
        emptyMessage="Prijava pada nije pronađena."
        onRetry={() => void refetch()}
      >
        {data && <CrashBody report={data} />}
      </DataState>
    </div>
  );
}
