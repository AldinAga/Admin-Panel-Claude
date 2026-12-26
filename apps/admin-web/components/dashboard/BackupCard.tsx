import { formatDateTime } from '@/lib/format';
import type { BackupStatus } from '@/lib/schemas';

/** "pre 5 h" (whole hours, rounded down), "pre manje od 1 h" under an hour. */
export function backupAgeText(ageHours: number): string {
  const h = Math.floor(ageHours);
  return h < 1 ? 'pre manje od 1 h' : `pre ${h} h`;
}

/** Last verified backup of the Central Admin, in the warning tone when it is older than the limit or there is no status at all. */
export function BackupCard({ status }: { status: BackupStatus }) {
  return (
    <div data-testid="backup-card" data-tone={status.stale ? 'warning' : 'normal'}>
      <dl>
        <dt className="key-sub">Poslednji backup</dt>
        <dd className="key-id">{status.ageHours === null ? 'nema podatka' : backupAgeText(status.ageHours)}</dd>
        {status.lastSuccessAt && <dd className="key-sub-value">{formatDateTime(status.lastSuccessAt)}</dd>}
      </dl>
      {status.stale && (
        <p role="status" className="notice notice-warn" data-testid="backup-stale">
          {status.ageHours === null
            ? 'Nema zapisa o uspešnom backupu.'
            : `Backup je stariji od ${status.staleAfterHours} h.`}{' '}
          Proveri noćni backup na serveru.
        </p>
      )}
    </div>
  );
}
