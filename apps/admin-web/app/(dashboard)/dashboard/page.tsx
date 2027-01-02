'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { AreaChart } from '@/components/dashboard/AreaChart';
import { InstallationsList } from '@/components/dashboard/InstallationsList';
import { BackupCard } from '@/components/dashboard/BackupCard';
import { KeyCard } from '@/components/dashboard/KeyCard';
import { KpiCard, type KpiTrend } from '@/components/dashboard/KpiCard';
import { PeriodSwitch, type Period } from '@/components/dashboard/PeriodSwitch';
import { StatusRing } from '@/components/dashboard/StatusRing';
import { GlassCard } from '@/components/glass/GlassCard';
import DataState from '@/components/DataState';
import { useBackupStatus } from '@/hooks/useBackupStatus';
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

/** "1 alarm nije stigao" / "3 alarma nisu stigla" / "5 alarma nije stiglo". */
function undeliveredSentence(n: number): string {
  return `${n} ${pluralSr(n, 'alarm nije stigao', 'alarma nisu stigla', 'alarma nije stiglo')} na Telegram`;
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

/** "Dobro jutro" until 11, "Dobar dan" until 18, "Dobro veče" otherwise, by this device's clock. */
function greeting(hour: number = new Date().getHours()): string {
  if (hour >= 5 && hour < 11) return 'Dobro jutro';
  return hour >= 11 && hour < 18 ? 'Dobar dan' : 'Dobro veče';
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
  const backup = useBackupStatus().data;
  // Without placeholder data a window switch shows loading, never the previous window under the new label.
  const trends = trendsQuery.data;
  const installations = useRecentInstallations(can(me, 'installation.read'));
  const [search, setSearch] = useState('');
  const needle = search.trim().toLocaleLowerCase('sr-Latn');
  const recent = installations.data?.items ?? [];
  const found = needle ? recent.filter((i) => `${i.clientName} ${i.name ?? ''}`.toLocaleLowerCase('sr-Latn').includes(needle)) : recent;
  const total = (key: 'trial' | 'active' | 'pastDue' | 'suspended') => data?.subscriptions.reduce((n, s) => n + s[key], 0) ?? 0;
  const retryingAlerts = data?.alerts.channel === 'on' ? data.alerts.undelivered - data.alerts.abandoned : 0;

  return (
    <div className="dash">
      {/* The top bar shows this title too, so the heading is visually hidden; it is the page's one h1, present while loading. */}
      <h1 className="page-title-sr">Kontrolna tabla</h1>
      <div className="dash-head">
        {me && prefs.welcome === 'on' && (
          <section aria-label="Dobrodošlica" className="welcome">
            <p className="welcome-title">
              {greeting()}, {me.name}
            </p>
            <p className="welcome-sub">Licence, instalacije i naplata na jednom mestu.</p>
          </section>
        )}
        <div className="dash-toolbar">
          <PeriodSwitch value={period} onChange={setPeriod} />
        </div>
      </div>
      {/* Outside DataState and the hide-panel prefs on purpose: a stale backup must show even when the summary fails to load or
          the operator hid the key panel. */}
      {backup?.configured && (
        <Panel title="Backup Centralnog admina" subtitle="Poslednji proveren noćni backup" className="dash-backup">
          <BackupCard status={backup} />
        </Panel>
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

            {data.alerts.channel === 'off' && (
              <p role="status" className="notice notice-warn" data-testid="alerts-off-banner">
                Alarmi su isključeni (ALERT_PROVIDER nije podešen): ništa ne stiže na Telegram.
              </p>
            )}
            {data.alerts.undelivered > 0 && (
              <p role="status" className="notice notice-warn" data-testid="alerts-undelivered-banner">
                {undeliveredSentence(data.alerts.undelivered)}.
                {data.alerts.abandoned > 0 && ` Za ${data.alerts.abandoned} ${pluralSr(data.alerts.abandoned, 'alarm', 'alarma', 'alarma')} nema daljih pokušaja.`}
                {retryingAlerts > 0 && ` Ponovno slanje je zakazano za ${retryingAlerts} ${pluralSr(retryingAlerts, 'alarm', 'alarma', 'alarma')}.`}
                {retryingAlerts > 0 && data.alerts.gaveUp > 0 && ` Slanje ${data.alerts.gaveUp} od njih nije uspelo više puta zaredom.`}
                {' '}Proveri bota i vezu. Stanje je dostupno i na /v1/health/alerts.
              </p>
            )}

            <div className="bento">
              {shows('kpi') && (
                <section className="kpis" aria-label="Ključni pokazatelji">
                  <KpiCard
                    className="kpi-hero"
                    testId="kpi-subscriptions"
                    label="Pretplate u radu"
                    value={total('trial') + total('active') + total('pastDue')}
                    trend={trends ? delta(period, trends.days, trends.series.subscriptionsLive, trends.previous.subscriptionsLive) : undefined}
                    spark={trends?.series.subscriptionsLive}
                    trendPending={trendsQuery.isLoading}
                    sparkColor="var(--series-1)"
                  >
                    {(can(me, 'client.write') || can(me, 'client.read')) && (
                      <div className="hero-actions">
                        {can(me, 'client.write') && (
                          <Link href="/clients?new=1" className="pill pill-solid">
                            Novi klijent
                          </Link>
                        )}
                        {can(me, 'client.read') && (
                          <Link href="/invoices" className="pill">
                            Fakture
                          </Link>
                        )}
                      </div>
                    )}
                    <dl className="minis">
                      <div>
                        <dt>Aktivne</dt>
                        <dd>{total('active')}</dd>
                      </div>
                      <div>
                        <dt>Probne</dt>
                        <dd>{total('trial')}</dd>
                      </div>
                      <div>
                        <dt>Kasne</dt>
                        <dd>{total('pastDue')}</dd>
                      </div>
                    </dl>
                  </KpiCard>

                  <div className="tiles">
                    <KpiCard
                      className="kpi-accent"
                      testId="kpi-clients"
                      label="Aktivni klijenti"
                      value={data.clients.active}
                      trend={trends ? delta(period, trends.days, trends.series.clientsActive, trends.previous.clientsActive) : undefined}
                      trendPending={trendsQuery.isLoading}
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
                      action={
                        data.installations.silent > 0 && can(me, 'installation.read') ? (
                          <Link href="/fleet?state=silent" className="kpi-link">
                            Utihnule instalacije
                          </Link>
                        ) : undefined
                      }
                    />
                    <KpiCard
                      testId="kpi-suspended"
                      label="Suspendovane"
                      value={total('suspended')}
                      trend={{ text: 'pretplate' }}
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
                  </div>
                </section>
              )}
              {shows('charts') && (
                <Panel
                  title="Pretplate po proizvodu"
                  subtitle={`Probne, aktivne i kasne s plaćanjem${trends ? `, poslednjih ${trends.days} dana` : ''}`}
                >
                  <TrendsPanel trends={trends} isLoading={trendsQuery.isLoading} error={trendsQuery.error} />
                </Panel>
              )}
            </div>

            <div className="bento-low">
              {(shows('key') || shows('charts')) && (
                <div className="bento-side">
                  {shows('key') && (
                    <Panel title="Ključ za potpisivanje" subtitle="Aktivni ključ licenci">
                      <KeyCard activeKeyId={data.keys.activeKeyId} lastRotationAt={data.keys.lastRotationAt} />
                    </Panel>
                  )}
                  {shows('charts') && (
                    <Panel title="Stanje pretplata" subtitle="Svi proizvodi">
                      <StatusRing
                        parts={[
                          { label: 'Aktivne', value: total('active'), tone: 'ok' },
                          { label: 'Probne', value: total('trial'), tone: 'accent' },
                          { label: 'Kasne s plaćanjem', value: total('pastDue'), tone: 'warn' },
                          { label: 'Suspendovane', value: total('suspended'), tone: 'danger' },
                        ]}
                      />
                    </Panel>
                  )}
                </div>
              )}
              {shows('installations') && can(me, 'installation.read') && (
                <Panel title="Instalacije" subtitle="Najnovije, sa poslednjim kontaktom">
                  <div className="panel-tools">
                    <input
                      type="search"
                      className="glass-input panel-search"
                      placeholder="Pretraga"
                      aria-label="Pretraži najnovije instalacije"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                    <Link href="/installations" className="pill">
                      Sve instalacije
                    </Link>
                  </div>
                  {installations.isLoading ? (
                    <p role="status" className="chart-empty">
                      Učitavanje...
                    </p>
                  ) : installations.error ? (
                    <p role="alert" className="chart-empty">
                      Instalacije nisu učitane.
                    </p>
                  ) : needle && found.length === 0 ? (
                    <p role="status" className="chart-empty">
                      Nema pogotka među najnovijim instalacijama.
                    </p>
                  ) : (
                    <InstallationsList items={found} />
                  )}
                </Panel>
              )}
            </div>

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
            {shows('kpi') && (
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
            )}
          </>
        )}
      </DataState>
    </div>
  );
}
