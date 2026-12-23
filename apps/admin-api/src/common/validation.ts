import { DomainError } from './errors';

// Field validation failures on the catalogue endpoints are 422 (the request is
// well-formed JSON but its values are unacceptable), with a Serbian message.
export const unprocessable = (message: string, code = 'validation_error') => new DomainError(code, message, 422);

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function asRecord(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

export function isUniqueViolation(err: unknown): boolean {
  // Drizzle wraps driver errors; the SQLSTATE lives on the error or its cause.
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

// Required trimmed text with a length cap.
export function requiredText(label: string, v: unknown, max: number): string {
  if (typeof v !== 'string' || v.trim() === '' || v.trim().length > max) {
    throw unprocessable(`Polje "${label}" je obavezno (najviše ${max} karaktera).`);
  }
  return v.trim();
}

// Optional trimmed text; absent, null or an empty string all mean "no value".
export function optionalText(label: string, v: unknown, max: number): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.trim().length > max) {
    throw unprocessable(`Polje "${label}" može imati najviše ${max} karaktera.`);
  }
  return v.trim() === '' ? null : v.trim();
}

// C0/C1 controls including U+0000 (Postgres text/jsonb refuses it), and a lone UTF-16 surrogate, which JSON.stringify
// emits as an escape that jsonb rejects: both would otherwise surface as a 500 at the audit insert.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// Optional free-text reason for an operator action. Absent, null or blank all mean "none" (the caller decides
// whether that is allowed); a non-string, a control character or more than `max` trimmed characters is 422
// invalid_reason. The text is never echoed back in the message: it can hold personal data.
export function reasonOf(v: unknown, max = 500): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || CONTROL_CHARS.test(v) || v.trim().length > max) {
    throw unprocessable(`Razlog mora biti tekst bez kontrolnih znakova, najviše ${max} karaktera.`, 'invalid_reason');
  }
  return v.trim() === '' ? null : v.trim();
}

export function listStatusFilter(query: Record<string, unknown>): 'active' | 'archived' | undefined {
  const s = query.status;
  if (s === undefined) return undefined;
  if (s !== 'active' && s !== 'archived') throw unprocessable('Status mora biti "active" ili "archived".');
  return s;
}

export function statusOf(v: unknown): 'active' | 'archived' {
  if (v !== 'active' && v !== 'archived') throw unprocessable('Status mora biti "active" ili "archived".');
  return v;
}

// Rejects any body key outside the allow-list, naming the first offender.
// Silently ignoring extras would let `{ id, name }` look accepted while only
// `name` was applied, hiding client mistakes and mass-assignment attempts.
export function rejectUnknownFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const bad = Object.keys(body).find((k) => !allowed.includes(k));
  if (bad !== undefined) throw unprocessable(`Nepoznato polje: ${bad}.`, 'unknown_field');
}

const sqlState = (err: unknown): string | undefined => {
  // Drizzle wraps driver errors; the SQLSTATE lives on the error or its cause.
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
};

// A foreign-key (23503) or CHECK (23514) violation means a value the service
// did not foresee (usually a row that vanished or changed between its read and
// its write). It is the caller's bad input, not a server fault, so it must
// never surface as a 500.
export function rethrowConstraintViolation(err: unknown): never {
  const state = sqlState(err);
  if (state === '23503') {
    throw unprocessable('Povezani zapis ne postoji ili je u međuvremenu promenjen. Osvežite prikaz i pokušajte ponovo.', 'invalid_reference');
  }
  if (state === '23514') {
    throw unprocessable('Neka od vrednosti nije u dozvoljenom opsegu.', 'constraint_violation');
  }
  throw err;
}

// A unique violation on one NAMED constraint. Any other unique violation is not
// the case the caller knows how to explain and must stay an error.
export function isUniqueViolationOn(err: unknown, constraint: string): boolean {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const state = e?.code ?? e?.cause?.code;
  return state === '23505' && (e?.constraint ?? e?.cause?.constraint) === constraint;
}

// A deadlock (40P01) or serialization failure (40001) means two requests
// touched the same rows in conflicting order and Postgres sacrificed one. The
// callers lock in a fixed order so this should not happen; if it ever does,
// the loser is told to retry instead of getting a 500, and nothing was written.
export function rethrowLockConflict(err: unknown): never {
  const state = sqlState(err);
  if (state === '40P01' || state === '40001') {
    throw new DomainError('installation_busy', 'Instalacija se trenutno menja drugom radnjom. Pokušajte ponovo.', 409);
  }
  throw err;
}
