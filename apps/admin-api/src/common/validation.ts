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
