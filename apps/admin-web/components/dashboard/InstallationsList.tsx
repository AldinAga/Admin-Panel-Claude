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

/**
 * The API's silent rule (`installations.silentAfterMinutes`) applied to one row. Only an active installation can be
 * "silent". The API also falls back to the first licence time; the list has no such field, so creation time stands in.
 */
export function installationTone(
  i: Pick<InstallationListItem, 'status' | 'lastHeartbeatAt' | 'createdAt'>,
  now = Date.now(),
  silentAfterMinutes = 30,
): RowTone {
  if (i.status === 'revoked') return 'off';
  if (i.status !== 'active') return 'warning';
  const reference = i.lastHeartbeatAt ?? i.createdAt;
  return now - new Date(reference).getTime() > silentAfterMinutes * 60_000 ? 'warning' : 'ok';
}

function contact(i: InstallationListItem, silentAfterMinutes: number): string {
  if (i.status === 'revoked') return 'opozvana';
  if (i.status === 'pending') return 'čeka aktivaciju';
  const base = i.lastHeartbeatAt ? formatRelative(i.lastHeartbeatAt) : 'bez kontakta';
  // The colour alone must not carry "silent": say it in words too.
  return installationTone(i, Date.now(), silentAfterMinutes) === 'warning' ? `${base} · utihnula` : base;
}

/** The newest installations, each with a status dot (green fresh, amber silent/pending, red revoked) and last contact. */
export function InstallationsList({ items, silentAfterMinutes = 30 }: { items: InstallationListItem[]; silentAfterMinutes?: number }) {
  if (items.length === 0) return <p className="chart-empty">Još nema instalacija.</p>;
  const now = Date.now();
  return (
    <ul className="list">
      {items.map((i) => {
        const tone = installationTone(i, now, silentAfterMinutes);
        return (
          <li key={i.id} data-tone={tone}>
            <span className={DOT_CLASS[tone]} aria-hidden="true" />
            <Link href={`/installations/${i.id}`} className="list-link">
              {i.clientName}
              {i.name ? <span className="list-sub"> · {i.name}</span> : null}
            </Link>
            <span className="right">{contact(i, silentAfterMinutes)}</span>
          </li>
        );
      })}
    </ul>
  );
}
