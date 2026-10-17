import { statusLabel, statusTone } from '@/lib/status-labels';

/**
 * The status in words, with its tone as `data-tone` (styled in globals.css). The word is the primary signal: the tint
 * and the leading dot only reinforce it, so the badge still reads in forced-colors mode or to a colour-blind operator.
 */
export function StatusBadge({ status }: { status: string | null | undefined }) {
  return (
    <span className="status-badge" data-tone={statusTone(status)}>
      {statusLabel(status)}
    </span>
  );
}

export default StatusBadge;
