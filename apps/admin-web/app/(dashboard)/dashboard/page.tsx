'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import DataState from '@/components/DataState';
import { useDashboard } from '@/hooks/useDashboard';
import { useMe } from '@/hooks/useMe';
import { formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section
      aria-label={title}
      className="rounded-lg border border-gray-200 bg-white p-5 dark:border-gray-700 dark:bg-gray-800"
    >
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{title}</h2>
      {children}
    </section>
  );
}

/**
 * One figure. `warn` is exposed as data-tone so tests and styles key on a stable
 * attribute rather than on class names.
 */
function Stat({ label, value, warn = false, testId }: { label: string; value: number; warn?: boolean; testId?: string }) {
  return (
    <div
      data-testid={testId}
      data-tone={warn ? 'warning' : 'normal'}
      className={
        warn
          ? 'rounded-md border-2 border-amber-400 bg-amber-50 px-3 py-2 dark:border-amber-500 dark:bg-amber-900/30'
          : 'px-3 py-2'
      }
    >
      <div className={warn ? 'text-2xl font-bold text-amber-800 dark:text-amber-300' : 'text-2xl font-bold'}>{value}</div>
      <div className="text-sm text-gray-600 dark:text-gray-400">{label}</div>
    </div>
  );
}

export default function DashboardPage() {
  const { data, isLoading, error, refetch } = useDashboard();
  const { data: me } = useMe();

  return (
    <div className="space-y-6">
      <h1 className="admin-heading text-2xl font-bold">Kontrolna tabla</h1>
      <DataState isLoading={isLoading} error={error} isEmpty={!data} onRetry={() => void refetch()}>
        {data && (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            <Card title="Klijenti">
              <div className="flex gap-4">
                <Stat label="Aktivni" value={data.clients.active} />
                <Stat label="Arhivirani" value={data.clients.archived} />
              </div>
            </Card>

            <Card title="Instalacije">
              <div className="grid grid-cols-2 gap-2">
                <Stat label="Na čekanju" value={data.installations.pending} />
                <Stat label="Aktivne" value={data.installations.active} />
                <Stat label="Opozvane" value={data.installations.revoked} />
                <Stat
                  testId="installations-silent"
                  label="utihnule preko 24 h"
                  value={data.installations.silentOver24h}
                  warn={data.installations.silentOver24h > 0}
                />
              </div>
            </Card>

            <Card title="Red događaja">
              <div className="flex gap-4">
                <Stat label="Na čekanju" value={data.outbox.pending} />
                <Stat testId="outbox-stuck" label="Zaglavljeni" value={data.outbox.stuck} warn={data.outbox.stuck > 0} />
              </div>
              {/* Only operators who may act on the queue get a way into it; the API enforces this regardless. */}
              {can(me, 'outbox.manage') && (
                <Link href="/outbox" className="mt-3 inline-block text-sm font-medium text-primary-600 hover:underline">
                  Red događaja
                </Link>
              )}
            </Card>

            <Card title="Ključ za potpisivanje">
              {data.keys.activeKeyId ? (
                <dl className="space-y-1 text-sm">
                  <div>
                    <dt className="text-gray-500 dark:text-gray-400">Aktivni ključ</dt>
                    <dd className="font-mono">{data.keys.activeKeyId}</dd>
                  </div>
                  <div>
                    <dt className="text-gray-500 dark:text-gray-400">Poslednja rotacija</dt>
                    <dd>{formatDateTime(data.keys.lastRotationAt)}</dd>
                  </div>
                </dl>
              ) : (
                <p className="text-sm text-gray-600 dark:text-gray-400">Nema aktivnog ključa</p>
              )}
            </Card>

            <div className="md:col-span-2 xl:col-span-2">
              <Card title="Pretplate">
                {data.subscriptions.length === 0 ? (
                  <p className="text-sm text-gray-600 dark:text-gray-400">Nema pretplata.</p>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-500 dark:text-gray-400">
                        <th scope="col" className="py-1 pr-4">Proizvod</th>
                        <th scope="col" className="py-1 pr-4">Probne</th>
                        <th scope="col" className="py-1 pr-4">Aktivne</th>
                        <th scope="col" className="py-1 pr-4">Neplaćene</th>
                        <th scope="col" className="py-1">Suspendovane</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.subscriptions.map((s) => (
                        <tr key={s.productKey} className="border-t border-gray-100 dark:border-gray-700">
                          <td className="py-1 pr-4 font-medium">{s.productKey}</td>
                          <td className="py-1 pr-4">{s.trial}</td>
                          <td className="py-1 pr-4">{s.active}</td>
                          <td className="py-1 pr-4">{s.pastDue}</td>
                          <td className="py-1">{s.suspended}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Card>
            </div>
          </div>
        )}
      </DataState>
    </div>
  );
}
