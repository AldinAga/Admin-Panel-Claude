'use client';

import { useRef, useState } from 'react';
import DataState from '@/components/DataState';
import { DemoActionDialog } from '@/components/DemoActionDialog';
import { DemoCredentialsPanel } from '@/components/DemoCredentialsPanel';
import { GlassCard } from '@/components/glass/GlassCard';
import { inputClass, primaryButtonClass, secondaryButtonClass, dangerButtonClass } from '@/components/ModalShell';
import { useDemoActions, useDemoConfig, useDemoTenants } from '@/hooks/useDemo';
import { ApiError } from '@/lib/api';
import {
  attemptFor,
  blockLines,
  classifyDemoError,
  formatBelgrade,
  limitReached,
  type Attempt,
  type DemoCredentials,
  type DemoTenant,
} from '@/lib/demo';

const btn = 'min-h-[40px]';

type Busy = { kind: 'create' | 'reset' | 'delete'; id?: string } | null;
type Notice = { tone: 'status' | 'alert'; text: string } | null;

export default function DemoRestoraniPage() {
  const config = useDemoConfig();
  const list = useDemoTenants();
  const actions = useDemoActions();

  const [name, setName] = useState('');
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<Notice>(null);
  // Credentials live only in this component's state: not in a query, storage, the URL or the console.
  const [credentials, setCredentials] = useState<{ title: string; data: DemoCredentials } | null>(null);
  const [dialog, setDialog] = useState<{ kind: 'reset' | 'delete'; tenant: DemoTenant } | null>(null);
  // A ref, not state, guards the double click: the second click can land before React re-renders the disabled button.
  const inFlight = useRef(false);
  // The create attempt in progress; kept after a network failure so the retry reuses its Idempotency-Key.
  const attempt = useRef<Attempt | null>(null);

  const tenants = list.data ?? [];
  const blockingError = [config.error, list.error].find((e) => e instanceof ApiError && (e.code === 'demo_not_configured' || e.status === 503 || e.status === 403));
  if (blockingError instanceof ApiError) {
    const notConfigured = blockingError.code === 'demo_not_configured';
    return (
      <div className="page">
        <div className="page-head">
          <h1 className="page-title-sr">Demo restorani</h1>
        </div>
        <p role={notConfigured ? 'status' : 'alert'} className="notice notice-warn">
          {notConfigured ? 'Demo administracija nije podešena' : blockingError.status === 403 ? 'Nemate dozvolu.' : 'Demo administracija nije dostupna'}
        </p>
      </div>
    );
  }

  const reached = limitReached(config.data, tenants.length);
  const max = config.data?.limit.max;

  /** Runs one request at a time; a failure becomes a notice and the list is re-read, local state is never patched. */
  async function run<T>(next: NonNullable<Busy>, task: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
    if (inFlight.current) return { ok: false };
    inFlight.current = true;
    setBusy(next);
    setNotice(null);
    try {
      return { ok: true, value: await task() };
    } catch (error) {
      const failure = classifyDemoError(error);
      if (!failure.keepKey) attempt.current = null;
      setNotice({ tone: 'alert', text: failure.message });
      if (failure.refresh) void actions.refresh();
      setDialog(null);
      return { ok: false };
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  async function create() {
    const label = name.trim();
    const current = (attempt.current = attemptFor(attempt.current, label));
    const out = await run({ kind: 'create' }, () => actions.create(label, current.key));
    if (!out.ok) return;
    attempt.current = null;
    setName('');
    if (out.value) setCredentials({ title: `Podaci za prijavu: ${out.value.name}`, data: out.value });
    else setNotice({ tone: 'status', text: 'Demo restoran je već napravljen u ranijem pokušaju. Podaci za prijavu se ne prikazuju ponovo. Resetujte ga da dobijete nove.' });
  }

  async function confirm(typed: string) {
    if (!dialog) return;
    const { kind, tenant } = dialog;
    if (kind === 'reset') {
      const out = await run({ kind, id: tenant.id }, () => actions.reset(tenant.id));
      if (!out.ok) return;
      setDialog(null);
      setCredentials({ title: `Novi podaci za prijavu: ${tenant.name}`, data: out.value });
    } else {
      const out = await run({ kind, id: tenant.id }, () => actions.remove(tenant.id, typed));
      if (!out.ok) return;
      setDialog(null);
      setNotice({ tone: 'status', text: 'Demo restoran je obrisan.' });
    }
  }

  const creating = busy?.kind === 'create';

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title-sr">Demo restorani</h1>
      </div>

      {notice && (
        <p role={notice.tone === 'alert' ? 'alert' : 'status'} className={`notice ${notice.tone === 'alert' ? 'notice-danger' : 'notice-ok'}`}>
          {notice.text}
        </p>
      )}

      <GlassCard className="space-y-3 p-5">
        <h2 className="text-base font-semibold">Novi demo restoran</h2>
        <div className="space-y-1">
          <label htmlFor="demo-name" className="block text-sm font-medium">
            Naziv (nije obavezan)
          </label>
          <input
            id="demo-name"
            value={name}
            maxLength={120}
            autoComplete="off"
            disabled={creating}
            onChange={(e) => setName(e.target.value)}
            className={inputClass}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void create()}
            disabled={creating || reached || config.isLoading}
            aria-busy={creating}
            aria-describedby={reached ? 'demo-limit' : undefined}
            className={`${primaryButtonClass} ${btn}`}
          >
            Napravi demo restoran
          </button>
          {creating && (
            <p role="status" className="text-sm text-soft">
              Pravljenje u toku...
            </p>
          )}
        </div>
        {reached && (
          <p id="demo-limit" className="text-sm text-soft">
            {`Najveći broj demo restorana je ${max}. Obrišite jedan da biste napravili novi.`}
          </p>
        )}
      </GlassCard>

      {config.data && (
        <GlassCard className="space-y-2 p-5">
          <h2 className="text-base font-semibold">Šta demo ne šalje</h2>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {blockLines(config.data).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </GlassCard>
      )}

      <GlassCard className="p-5">
        <h2 className="text-base font-semibold">Demo restorani</h2>
        <DataState
          isLoading={list.isLoading}
          error={list.error}
          isEmpty={tenants.length === 0}
          emptyMessage="Nema demo restorana"
          onRetry={() => void list.refetch()}
        >
          <ul className="divide-y divide-white/10">
            {tenants.map((t) => {
              const rowBusy = busy?.id === t.id;
              return (
                <li key={t.id} className="flex flex-wrap items-center justify-between gap-3 py-3" aria-busy={rowBusy}>
                  <div className="min-w-0 space-y-1">
                    <p className="flex flex-wrap items-center gap-2 font-medium">
                      <span>{t.name}</span>
                      <span role="status" className="status-badge" data-tone="warn">
                        DEMO
                      </span>
                    </p>
                    <p className="text-sm text-soft">
                      <code>{t.slug}</code>
                    </p>
                    <p className="text-sm text-soft">Poslednji reset: {formatBelgrade(t.demoSeededAt)}</p>
                    <p className="text-sm text-soft">Napravljen: {formatBelgrade(t.createdAt)}</p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className={`${secondaryButtonClass} ${btn}`}
                      aria-label={`Resetuj ${t.name}`}
                      disabled={busy !== null}
                      onClick={() => setDialog({ kind: 'reset', tenant: t })}
                    >
                      Resetuj
                    </button>
                    <button
                      type="button"
                      className={`${dangerButtonClass} ${btn}`}
                      aria-label={`Obriši ${t.name}`}
                      disabled={busy !== null}
                      onClick={() => setDialog({ kind: 'delete', tenant: t })}
                    >
                      Obriši
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </DataState>
      </GlassCard>

      {dialog && (
        <DemoActionDialog
          key={`${dialog.kind}-${dialog.tenant.id}`}
          kind={dialog.kind}
          tenant={dialog.tenant}
          busy={busy?.id === dialog.tenant.id}
          onConfirm={(typed) => void confirm(typed)}
          onCancel={() => setDialog(null)}
        />
      )}
      {credentials && <DemoCredentialsPanel credentials={credentials.data} title={credentials.title} onClose={() => setCredentials(null)} />}
    </div>
  );
}
