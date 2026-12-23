import type { StatusTone } from '@/lib/status-labels';

// The server decides the state (licence-state.ts in admin-api); this only names it. The word is the signal, the tint reinforces it.
export const LICENCE_STATE_LABEL: Record<string, { label: string; tone: StatusTone }> = {
  valid: { label: 'Važi', tone: 'good' },
  grace: { label: 'Odlaganje', tone: 'warn' },
  expired: { label: 'Istekla', tone: 'bad' },
  locked: { label: 'Zaključana', tone: 'bad' },
};

export function LicenceStateBadge({ state }: { state: string | null | undefined }) {
  const info = state ? LICENCE_STATE_LABEL[state] : undefined;
  if (!info) return <span className="text-soft">Bez licence</span>;
  return (
    <span className="status-badge" data-tone={info.tone} data-licence-state={state}>
      {info.label}
    </span>
  );
}

export default LicenceStateBadge;
