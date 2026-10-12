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
};

export function statusLabel(status: string | null | undefined): string {
  if (!status) return '—';
  return STATUSES[status]?.label ?? status;
}

export function statusTone(status: string | null | undefined): StatusTone {
  return (status && STATUSES[status]?.tone) || 'neutral';
}
