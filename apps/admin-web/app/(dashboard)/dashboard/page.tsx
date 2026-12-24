'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { AreaChart } from '@/components/dashboard/AreaChart';
import { InstallationsList } from '@/components/dashboard/InstallationsList';
import { KeyCard } from '@/components/dashboard/KeyCard';
import { KpiCard, type KpiTrend } from '@/components/dashboard/KpiCard';
import { PeriodSwitch, type Period } from '@/components/dashboard/PeriodSwitch';
import { StatusRing } from '@/components/dashboard/StatusRing';
import { GlassCard } from '@/components/glass/GlassCard';
import DataState from '@/components/DataState';
import { useDashboard } from '@/hooks/useDashboard';
import { useDashboardTrends } from '@/hooks/useDashboardTrends';
import { useMe } from '@/hooks/useMe';
import { useRecentInstallations } from '@/hooks/useRecentInstallations';
import type { DashboardTrends } from '@/lib/schemas';
import { can } from '@/lib/permissions';
import { usePrefs } from '@/hooks/usePrefs';

/** Serbian plural: 1, 21, 31 ... take "one"; 2-4, 22-24 ... take "few"; everything else (0, 5-20, 11-14, 25 ...) takes "many". */
function pluralSr(n: number, one: string, few: string, many: string): string {
  const last = n % 10;
  const lastTwo = n % 100;
  if (last === 1 && lastTwo !== 11) return one;
  if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) return few;
  return many;
}

/** "1 instalacija je utihnula" / "3 instalacije su utihnule" / "5 instalacija je utihnulo". */
function silentSentence(n: number): string {
  return `${n} ${pluralSr(n, 'instalacija je utihnula', 'instalacije su utihnule', 'instalacija je utihnulo')}`;
}

function Panel({ title, subtitle, children, className }: { title: string; subtitle?: string; children: ReactNode; className?: string }) {
  return (
    <GlassCard as="section" aria-label={title} className={`panel ${className ?? ''}`}>
      <h2>{title}</h2>
      {subtitle && <p className="panel-sub">{subtitle}</p>}
      {children}
    </GlassCard>
  );
}

/**
 * "+3 za 7 dana" / "+1 u odnosu na juče" from the cumulative series. "Danas" has no hourly data behind it, so it
 * compares today's total with yesterday's (the last two points of the 7-day series); 7 and 30 compare today with the
 * day before the window began (`previous`), which makes the delta cover exactly 7 or 30 days of change.
 */
function delta(period: Period, days: number, series: number[], previous: number): KpiTrend | undefined {
  if (series.length === 0) return undefined;
  const last = series[series.length - 1];
  const from = period === 'today' ? series[series.length - 2] : previous;
  if (from === undefined) return undefined;
  const diff = last - from;
  const span = period === 'today' ? 'u odnosu na juče' : `za ${days} dana`;
  if (diff === 0) return { text: `bez promene ${span}`, direction: 'flat' };
  return diff > 0 ? { text: `▲ +${diff} ${span}`, direction: 'up' } : { text: `▼ −${-diff} ${span}`, direction: 'down' };
}

function TrendsPanel({ trends, isLoading, error }: { trends: DashboardTrends | undefined; isLoading: boolean; error: unknown }) {
  if (error && !trends) {
    return (
      <p role="alert" className="chart-empty">
        {error instanceof Error && error.message ? error.message : 'Istorija nije dostupna.'}
      </p>
    );
  }
  if (isLoading || !trends)
    return (
      <p role="status" className="chart-empty chart-loading">
        Učitavanje...
      </p>
    );
  return (
    <>
      <AreaChart
        label="Pretplate po proizvodu"
        series={trends.byProduct.map((p) => ({
          key: p.productKey,
          label: p.name,
          values: p.live,
        }))}
        xLabels={{
          start: trends.days === 30 ? 'pre 29 dana' : 'pre 6 dana',
          end: 'danas',
        }}
      />
      <p className="chart-note">Istorija se računa iz datuma kreiranja; dani po UTC vremenu.</p>
    </>
  );
}

export default function DashboardPage() {
  const { data, isLoading, error, refetch } = useDashboard();
  const { data: me } = useMe();
  // Danas compares with yesterday, which the 7-day series already contains; only 30 dana needs its own window.
  const prefs = usePrefs();
  const [picked, setPeriod] = useState<Period | null>(null);
  const period = picked ?? prefs.period;
  const shows = (panel: string) => !prefs.hiddenPanels.includes(panel);
  const trendsQuery = useDashboardTrends(period === '30' ? 30 : 7);
  // Without placeholder data a window switch shows loading, never the previous window under the new label.
  const trends = trendsQuery.data;
  const installations = useRecentInstallations(can(me, 'installation.read'));

  return (
    <div className="dash">
      {/* The top bar shows this title too, so the heading is visually hidden; it is the page's one h1, present while loading. */}
      <h1 className="page-title-sr">Kontrolna tabla</h1>
      {me && prefs.welcome === 'on' && (
        <section aria-label="Dobrodošlica" className="welcome">
          <p className="welcome-title">Dobro došli, {me.name}</p>
          <div className="welcome-actions">
            {can(me, 'client.read') && (
              <Link href="/clients" className="btn-glass btn-glass-primary">
                Klijenti
              </Link>
            )}
            {can(me, 'client.read') && (
              <Link href="/invoices" className="btn-glass">
                Fakture
              </Link>
            )}
            {can(me, 'installation.read') && (
              <Link href="/installations" className="btn-glass">
                Instalacije
              </Link>
            )}
            {can(me, 'installation.read') && (
              <Link href="/fleet" className="btn-glass">
                Flota
              </Link>
            )}
          </div>
        </section>
      )}
      <DataState isLoading={isLoading} error={error} isEmpty={!data} onRetry={() => void refetch()}>
        {data && (
          <>
            {data.installations.silent > 0 && (
              <p role="status" className="notice notice-warn" data-testid="silent-banner">
                {silentSentence(data.installations.silent)} (bez signala duže od {data.installations.silentAfterMinutes} min).{' '}
                {can(me, 'installation.read') && (
                  <Link href="/fleet?state=silent" className="link-accent">
                    Pogledaj flotu
                  </Link>
                )}
              </p>
            )}
            <div className="dash-toolbar">
              <PeriodSwitch value={period} onChange={setPeriod} />
            </div>

            {shows('kpi') && (
              <>
                <section className="kpis" aria-label="Ključni pokazatelji">
                  <KpiCard
                    testId="kpi-clients"
                    label="Aktivni klijenti"
                    value={data.clients.active}
                    trend={trends ? delta(period, trends.days, trends.series.clientsActive, trends.previous.clientsActive) : undefined}
                    spark={trends?.series.clientsActive}
                    trendPending={trendsQuery.isLoading}
                    sparkColor="var(--series-1)"
                  />
                  <KpiCard
                    testId="kpi-subscriptions"
                    label="Pretplate u radu"
                    value={data.subscriptions.reduce((n, s) => n + s.trial + s.active + s.pastDue, 0)}
                    trend={trends ? delta(period, trends.days, trends.series.subscriptionsLive, trends.previous.subscriptionsLive) : undefined}
                    spark={trends?.series.subscriptionsLive}
                    trendPending={trendsQuery.isLoading}
                    sparkColor="var(--series-2)"
                  />
                  <KpiCard
                    testId="kpi-installations"
                    label="Aktivne instalacije"
                    value={data.installations.active}
                    tone={data.installations.silent > 0 ? 'warning' : 'normal'}
                    trend={{
                      testId: 'installations-silent',
                      tone: data.installations.silent > 0 ? 'warning' : 'normal',
                      direction: data.installations.silent > 0 ? 'down' : 'flat',
                      text:
                        data.installations.silent > 0
                          ? `▼ ${data.installations.silent} · Utihnule (> ${data.installations.silentAfterMinutes} min)`
                          : `0 · Utihnule (> ${data.installations.silentAfterMinutes} min)`,
                    }}
                    spark={trends?.series.installationsActive}
                    sparkColor="var(--series-3)"
                    action={
                      data.installations.silent > 0 && can(me, 'installation.read') ? (
                        <Link href="/fleet?state=silent" className="kpi-link">
                          Utihnule instalacije
                        </Link>
                      ) : undefined
                    }
                  />
                  <KpiCard
                    testId="kpi-outbox"
                    label="Red događaja"
                    value={data.outbox.pending}
                    tone={data.outbox.stuck > 0 ? 'warning' : 'normal'}
                    badge={
                      <span className="badge" data-testid="outbox-stuck" data-tone={data.outbox.stuck > 0 ? 'warning' : 'normal'}>
                        {data.outbox.stuck > 0 ? `${data.outbox.stuck} zaglavljen${data.outbox.stuck === 1 ? '' : 'ih'}` : 'nema zaglavljenih'}
                      </span>
                    }
                    trend={{ text: 'na čekanju' }}
                    // Only operators who may act on the queue get a way into it; the API enforces this regardless.
                    action={
                      can(me, 'outbox.manage') ? (
                        <Link href="/outbox" className="kpi-link">
                          Red događaja
                        </Link>
                      ) : undefined
                    }
                  />
                </section>

                <details className="howto">
                  <summary>Kako se računa</summary>
                  <div className="howto-body">
                    <p>
                      <b>Aktivni klijenti</b> su klijenti koji nisu arhivirani.
                    </p>
                    <p>
                      <b>Pretplate u radu</b> su probne, aktivne i one koje kasne s plaćanjem. Suspendovane se ne broje.
                    </p>
                    <p>
                      <b>Aktivne instalacije</b>: instalacija je utihnula kad nema signala duže od{' '}
                      {data.installations.silentAfterMinutes} min.
                    </p>
                  </div>
                </details>
              </>
            )}

            <section className="row2">
              {shows('charts') && (
              <Panel
                title="Pretplate po proizvodu"
                subtitle={`Probne, aktivne i kasne s plaćanjem${trends ? `, poslednjih ${trends.days} dana` : ''}`}
              >
                <TrendsPanel trends={trends} isLoading={trendsQuery.isLoading} error={trendsQuery.error} />
              </Panel>
              )}
              {shows('charts') && (
              <Panel title="Stanje pretplata" subtitle="Svi proizvodi">
                <StatusRing
                  parts={[
                    {
                      label: 'Aktivne',
                      value: data.subscriptions.reduce((n, s) => n + s.active, 0),
                      tone: 'ok',
                    },
                    {
                      label: 'Probne',
                      value: data.subscriptions.reduce((n, s) => n + s.trial, 0),
                      tone: 'accent',
                    },
                    {
                      label: 'Kasne s plaćanjem',
                      value: data.subscriptions.reduce((n, s) => n + s.pastDue, 0),
                      tone: 'warn',
                    },
                    {
                      label: 'Suspendovane',
                      value: data.subscriptions.reduce((n, s) => n + s.suspended, 0),
                      tone: 'danger',
                    },
                  ]}
                />
              </Panel>
              )}
            </section>

            <section className="row2">
              {shows('installations') && can(me, 'installation.read') && (
                <Panel title="Instalacije" subtitle="Najnovije, sa poslednjim kontaktom">
                  {installations.isLoading ? (
                    <p role="status" className="chart-empty">
                      Učitavanje...
                    </p>
                  ) : installations.error ? (
                    <p role="alert" className="chart-empty">
                      Instalacije nisu učitane.
                    </p>
                  ) : (
                    <InstallationsList items={installations.data?.items ?? []} />
                  )}
                </Panel>
              )}
              {shows('key') && (
                <Panel title="Ključ za potpisivanje" subtitle="Aktivni ključ licenci">
                  <KeyCard activeKeyId={data.keys.activeKeyId} lastRotationAt={data.keys.lastRotationAt} />
                </Panel>
              )}
            </section>

            {shows('numbers') && (
            <Panel title="Brojevi po proizvodu">
              {data.subscriptions.length === 0 ? (
                <p className="chart-empty">Nema pretplata.</p>
              ) : (
                <div className="table-scroll">
                  <table className="dash-table">
                    <thead>
                      <tr>
                        <th scope="col">Proizvod</th>
                        <th scope="col">Probne</th>
                        <th scope="col">Aktivne</th>
                        <th scope="col">Neplaćene</th>
                        <th scope="col">Suspendovane</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.subscriptions.map((s) => (
                        <tr key={s.productKey}>
                          <td className="font-medium">{s.productKey}</td>
                          <td>{s.trial}</td>
                          <td>{s.active}</td>
                          <td>{s.pastDue}</td>
                          <td>{s.suspended}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>
            )}
          </>
        )}
      </DataState>
    </div>
  );
}
