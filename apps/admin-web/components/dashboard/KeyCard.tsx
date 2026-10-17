import { formatDateTime } from '@/lib/format';

/**
 * UI-side reference only: the API has no rotation policy, so this is the interval the bar is drawn against, not
 * a rule the system enforces. The card says "preporučena" so it is never mistaken for one.
 */
export const ROTATION_REFERENCE_DAYS = 90;

function ageInDays(iso: string, now: number): number | null {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((now - t) / 86_400_000));
}

/** Active signing key with how long ago it was rotated, as a progress bar towards the reference interval. */
export function KeyCard({ activeKeyId, lastRotationAt }: { activeKeyId: string | null; lastRotationAt: string | null }) {
  if (!activeKeyId) return <p className="chart-empty">Nema aktivnog ključa</p>;

  const age = lastRotationAt ? ageInDays(lastRotationAt, Date.now()) : null;
  const pct = age === null ? 0 : Math.min(100, Math.round((age / ROTATION_REFERENCE_DAYS) * 100));
  const overdue = age !== null && age >= ROTATION_REFERENCE_DAYS;

  return (
    <div>
      <dl>
        <dt className="sr-only">Aktivni ključ</dt>
        <dd className="key-id">{activeKeyId}</dd>
        <dt className="key-sub">Poslednja rotacija</dt>
        <dd className="key-sub-value">{formatDateTime(lastRotationAt)}</dd>
      </dl>
      {age !== null && (
        <>
          <div
            className="key-bar"
            role="progressbar"
            aria-label="Starost ključa"
            aria-valuemin={0}
            aria-valuemax={ROTATION_REFERENCE_DAYS}
            aria-valuenow={Math.min(age, ROTATION_REFERENCE_DAYS)}
            aria-valuetext={`${age} dana od poslednje rotacije`}
            data-tone={overdue ? 'warning' : 'normal'}
          >
            <div style={{ width: `${pct}%` }} />
          </div>
          <p className="key-sub">
            Staro {age} dana · preporučena rotacija na {ROTATION_REFERENCE_DAYS} dana
          </p>
        </>
      )}
    </div>
  );
}
