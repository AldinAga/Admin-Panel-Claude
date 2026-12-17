// The API speaks lowercase status codes; operators read Serbian. Codes stay on
// the wire and are translated only at render time. An unknown code is shown
// as received rather than hidden, so a new server-side status is visible
// (if untranslated) instead of silently blank.

export type StatusTone = 'good' | 'warn' | 'bad' | 'neutral';

interface StatusInfo {
  label: string;
  tone: StatusTone;
}

const STATUSES: Record<string, StatusInfo> = {
  active: { label: 'Aktivna', tone: 'good' },
  pending: { label: 'Na čekanju', tone: 'warn' },
  retiring: { label: 'Povlači se', tone: 'warn' },
  retired: { label: 'Povučen', tone: 'neutral' },
  revoked: { label: 'Opozvana', tone: 'bad' },
  archived: { label: 'Arhivirana', tone: 'neutral' },
  trial: { label: 'Probna', tone: 'warn' },
  past_due: { label: 'Kasni plaćanje', tone: 'warn' },
  suspended: { label: 'Suspendovana', tone: 'bad' },
  cancelled: { label: 'Otkazana', tone: 'neutral' },
  // Phase 3: silent events, fleet warnings, release channels, update results, service states.
  silent: { label: 'Utihnula', tone: 'bad' },
  recovered: { label: 'Ponovo se javila', tone: 'good' },
  stale_backup: { label: 'Zastareo backup', tone: 'warn' },
  old_version: { label: 'Stara verzija', tone: 'warn' },
  lease_expiring: { label: 'Ističe zakup', tone: 'warn' },
  stable: { label: 'Stabilan', tone: 'good' },
  beta: { label: 'Beta', tone: 'warn' },
  succeeded: { label: 'Uspelo', tone: 'good' },
  failed: { label: 'Neuspelo', tone: 'bad' },
  rolled_back: { label: 'Vraćeno', tone: 'warn' },
  skipped: { label: 'Preskočeno', tone: 'neutral' },
  ok: { label: 'Radi', tone: 'good' },
  degraded: { label: 'Otežano', tone: 'warn' },
  down: { label: 'Ne radi', tone: 'bad' },
};

export function statusLabel(status: string | null | undefined): string {
  if (!status) return '—';
  return STATUSES[status]?.label ?? status;
}

export function statusTone(status: string | null | undefined): StatusTone {
  return (status && STATUSES[status]?.tone) || 'neutral';
}
