import Link from 'next/link';
import { formatRelative } from '@/lib/format';
import type { InstallationListItem } from '@/lib/schemas';

type RowTone = 'ok' | 'warning' | 'off';

// Written out in full: Tailwind drops @layer component classes it cannot find as literal strings, and a
// template-built name (`status-dot-${tone}`) is invisible to it.
const DOT_CLASS: Record<RowTone, string> = {
  ok: 'status-dot',
  warning: 'status-dot status-dot-warning',
  off: 'status-dot status-dot-off',
};

/** "Silent" is the API's verdict (`silent`, rule D1), never recomputed here: hosted rows and fresh activations are not silent. */
function installationTone(i: Pick<InstallationListItem, 'status' | 'silent'>): RowTone {
  if (i.status === 'revoked') return 'off';
  if (i.status !== 'active') return 'warning';
  return i.silent ? 'warning' : 'ok';
}

function contact(i: InstallationListItem): string {
  if (i.status === 'revoked') return 'opozvana';
  if (i.status === 'pending') return 'čeka aktivaciju';
  const base = i.lastHeartbeatAt ? formatRelative(i.lastHeartbeatAt) : 'bez kontakta';
  // The colour alone must not carry "silent": say it in words too.
  return i.silent ? `${base} · utihnula` : base;
}

/** The newest installations, each with a status dot (green fresh, amber silent/pending, red revoked) and last contact. */
export function InstallationsList({ items }: { items: InstallationListItem[] }) {
  if (items.length === 0) return <p className="chart-empty">Još nema instalacija.</p>;
  return (
    <ul className="list">
      {items.map((i) => {
        const tone = installationTone(i);
        return (
          <li key={i.id} data-tone={tone}>
            <span className={DOT_CLASS[tone]} aria-hidden="true" />
            <Link href={`/installations/${i.id}`} className="list-link">
              {i.clientName}
              {i.name ? <span className="list-sub"> · {i.name}</span> : null}
            </Link>
            <span className="right">{contact(i)}</span>
          </li>
        );
      })}
    </ul>
  );
}
