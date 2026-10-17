import Link from 'next/link';
import { formatRelative } from '@/lib/format';
import type { InstallationListItem } from '@/lib/schemas';

const SILENT_AFTER_MS = 24 * 3_600_000;

type RowTone = 'ok' | 'warning' | 'off';

// Written out in full: Tailwind drops @layer component classes it cannot find as literal strings, and a
// template-built name (`status-dot-${tone}`) is invisible to it.
const DOT_CLASS: Record<RowTone, string> = {
  ok: 'status-dot',
  warning: 'status-dot status-dot-warning',
  off: 'status-dot status-dot-off',
};

/** Same 24 h rule as the API's `silentOver24h`, applied to one row. Only an active installation can be "silent". */
export function installationTone(i: Pick<InstallationListItem, 'status' | 'lastHeartbeatAt'>, now = Date.now()): RowTone {
  if (i.status === 'revoked') return 'off';
  if (i.status !== 'active') return 'warning';
  if (!i.lastHeartbeatAt) return 'warning';
  return now - new Date(i.lastHeartbeatAt).getTime() > SILENT_AFTER_MS ? 'warning' : 'ok';
}

function contact(i: InstallationListItem): string {
  if (i.status === 'revoked') return 'opozvana';
  if (i.status === 'pending') return 'čeka aktivaciju';
  const base = i.lastHeartbeatAt ? formatRelative(i.lastHeartbeatAt) : 'bez kontakta';
  // The colour alone must not carry "silent": say it in words too.
  return installationTone(i) === 'warning' ? `${base} · utihnula` : base;
}

/** The newest installations, each with a status dot (green fresh, amber silent/pending, red revoked) and last contact. */
export function InstallationsList({ items }: { items: InstallationListItem[] }) {
  if (items.length === 0) return <p className="chart-empty">Još nema instalacija.</p>;
  const now = Date.now();
  return (
    <ul className="list">
      {items.map((i) => {
        const tone = installationTone(i, now);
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
