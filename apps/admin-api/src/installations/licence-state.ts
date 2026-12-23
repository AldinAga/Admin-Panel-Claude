import { sql, type SQL } from 'drizzle-orm';

// The operator-facing verdict on the newest licence of one installation. It applies the verifier's rule
// (@platform/licensing evaluateLicense, docs/license-state-matrix.md) to the stored payload, so it equals what a
// consumer computes at the same instant: a suspended or cancelled subscription is EXPIRED; otherwise now <= valid_until
// is VALID, now <= grace_until is GRACE (both ends inclusive), later is EXPIRED. Signature, key set and clock memory are
// the consumer's business and not re-checked here. Two things the verifier does not decide are added on top: a revoked
// installation (the gateway gets 403, matrix row "revoked installation") and the expiry mode (hard_lock, or anything but
// safe_mode, locks after grace, F3; safe_mode keeps the safe actions).
export const LICENCE_STATES = ['valid', 'grace', 'expired', 'locked'] as const;
export type LicenceState = (typeof LICENCE_STATES)[number];
export const LICENCE_STATE_FILTERS = [...LICENCE_STATES, 'none'] as const;

const REASONS = ['valid', 'grace', 'expired', 'revoked', 'suspended', 'cancelled', 'licence_suspended', 'licence_cancelled', 'hard_lock'] as const;
export type LicenceReason = (typeof REASONS)[number];

const STATE_OF: Record<LicenceReason, LicenceState> = {
  valid: 'valid',
  grace: 'grace',
  expired: 'expired',
  revoked: 'locked',
  suspended: 'locked',
  cancelled: 'locked',
  licence_suspended: 'locked',
  licence_cancelled: 'locked',
  hard_lock: 'locked',
};

// One sentence per cause; "expired" is the safe_mode case, a hard_lock product past grace is "locked".
const CAUSE: Record<LicenceReason, string> = {
  valid: 'Licenca je u roku.',
  grace: 'Rok licence je prošao, a odlaganje još traje; program radi dok ono ne istekne.',
  expired: 'Odlaganje je isteklo; proizvod radi u sigurnom režimu i dozvoljava samo bezbedne radnje.',
  revoked: 'Instalacija je opozvana; server joj više ne izdaje licencu i odbija njene zahteve.',
  suspended: 'Pretplata je suspendovana; program je zaključan čim preuzme novu licencu, najkasnije pri sledećem osvežavanju.',
  cancelled: 'Pretplata je otkazana; program je zaključan čim preuzme novu licencu, najkasnije pri sledećem osvežavanju.',
  // The live subscription row is no longer suspended or cancelled, but the newest issued licence still says so; the gateway
  // keeps that licence (and stays locked) until a new revision is issued.
  licence_suspended: 'Izdata licenca je označena kao suspendovana, a pretplata je ponovo aktivna; program ostaje zaključan dok ne stigne nova revizija.',
  licence_cancelled: 'Izdata licenca je označena kao otkazana, a pretplata više nije otkazana; program ostaje zaključan dok ne stigne nova revizija.',
  hard_lock: 'Odlaganje je isteklo, a proizvod je podešen na zaključavanje; poslovne akcije su odbijene.',
};

export function describeReason(reason: string | null): { state: LicenceState | null; cause: string | null } {
  if (reason === null || !(reason in STATE_OF)) return { state: null, cause: null };
  const r = reason as LicenceReason;
  return { state: STATE_OF[r], cause: CAUSE[r] };
}

// The same decision in SQL, so a list can filter and page on it. `installation` and `subscription` are the joined
// rows of the read query; `now` is passed in (never the database clock) so a test can fix it.
export function licenceReasonSql(now: Date): SQL {
  const at = sql`${now.toISOString()}::timestamptz`;
  const latest = sql`(SELECT l.payload FROM license l WHERE l.installation_id = installation.id ORDER BY l.revision DESC LIMIT 1)`;
  return sql`(CASE
    WHEN installation.status = 'revoked' THEN 'revoked'
    WHEN NOT EXISTS (SELECT 1 FROM license l WHERE l.installation_id = installation.id) THEN NULL
    WHEN subscription.status IN ('suspended', 'cancelled') THEN subscription.status
    WHEN ${latest}->>'subscription_status' IN ('suspended', 'cancelled') THEN 'licence_' || (${latest}->>'subscription_status')
    WHEN ${at} <= (${latest}->>'valid_until')::timestamptz THEN 'valid'
    WHEN ${at} <= (${latest}->>'grace_until')::timestamptz THEN 'grace'
    WHEN ${latest}->>'expiry_mode' = 'safe_mode' THEN 'expired'
    ELSE 'hard_lock'
  END)`;
}

export function reasonsOfFilter(filter: (typeof LICENCE_STATE_FILTERS)[number]): LicenceReason[] | 'none' {
  if (filter === 'none') return 'none';
  return REASONS.filter((r) => STATE_OF[r] === filter);
}
