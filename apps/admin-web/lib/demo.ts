import { z } from 'zod';
import { ApiError } from '@/lib/api';

/* Shapes of the BFF's /api/demo routes (which relay the POS cloud-api internal/demo-tenants contract). */

export const demoConfigSchema = z.object({
  mail: z.object({ allowed: z.boolean(), misconfigured: z.boolean() }),
  fiscal: z.object({ blocked: z.boolean(), reason: z.string() }),
  limit: z.object({ max: z.number().nullable() }),
});
export type DemoConfig = z.infer<typeof demoConfigSchema>;

export const demoTenantSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  demoSeededAt: z.string().nullable(),
  createdAt: z.string(),
});
export type DemoTenant = z.infer<typeof demoTenantSchema>;
export const demoTenantsSchema = z.array(demoTenantSchema);

export const demoCredentialsSchema = z.object({
  tenantId: z.string(),
  name: z.string(),
  ownerEmail: z.string(),
  password: z.string(),
  employees: z.array(z.object({ code: z.string(), name: z.string(), role: z.string(), pin: z.string() })),
});
export type DemoCredentials = z.infer<typeof demoCredentialsSchema>;

/** A create answered with `replayed: true` carries no credentials: the first attempt already made the demo. */
export const demoCreateSchema = z.union([z.object({ replayed: z.literal(true) }), demoCredentialsSchema]);

/** The text blocks under "Šta demo ne šalje", derived only from what GET config says. No address is ever shown. */
export function blockLines(config: DemoConfig): string[] {
  const mail = config.mail.misconfigured
    ? 'E-mail iz demoa je isključen (podešavanje nije ispravno)'
    : config.mail.allowed
      ? 'E-mail iz demoa ide samo na jednu adresu koju je odobrio vlasnik'
      : 'E-mail iz demoa je isključen';
  // Never claims "blokiran" while the server says the block is not implemented.
  const fiscal = config.fiscal.blocked ? 'Fiskal u demou je blokiran' : 'Fiskal u demou nije potvrđen kao blokiran';
  return [mail, 'Push i webhook se u demou ne šalju.', fiscal];
}

/** `max: null` means no limit. */
export function limitReached(config: DemoConfig | undefined, count: number): boolean {
  const max = config?.limit.max;
  return typeof max === 'number' && count >= max;
}

export type DemoFailure = {
  kind: 'gone' | 'conflict' | 'not_configured' | 'unavailable' | 'forbidden' | 'retry';
  message: string;
  /** The list is re-read afterwards: the server's list is the truth, local state is never patched. */
  refresh: boolean;
  /** A network failure or a 5xx may have succeeded on the server: the retry must reuse the Idempotency-Key. */
  keepKey: boolean;
};

export function classifyDemoError(error: unknown): DemoFailure {
  if (error instanceof ApiError) {
    if (error.code === 'demo_not_configured') {
      return { kind: 'not_configured', message: 'Demo administracija nije podešena', refresh: false, keepKey: false };
    }
    if (error.status === 404) return { kind: 'gone', message: 'Demo restoran više ne postoji.', refresh: true, keepKey: false };
    if (error.status === 409) {
      return { kind: 'conflict', message: 'Radnja nije dozvoljena za ovaj restoran.', refresh: true, keepKey: false };
    }
    if (error.status === 403) return { kind: 'forbidden', message: 'Nemate dozvolu.', refresh: false, keepKey: false };
    if (error.status === 503) {
      return { kind: 'unavailable', message: 'Demo administracija nije dostupna', refresh: false, keepKey: false };
    }
    return { kind: 'retry', message: 'Nije uspelo, probajte ponovo', refresh: true, keepKey: error.status >= 500 };
  }
  // fetch itself failed (offline, connection reset): the request may or may not have reached the server.
  return { kind: 'retry', message: 'Nije uspelo, probajte ponovo', refresh: true, keepKey: true };
}

/** v4 UUID. `crypto.randomUUID` exists only in secure contexts and staging is plain HTTP on the LAN, so fall back. */
export function newKey(): string {
  const c = globalThis.crypto;
  if (typeof c.randomUUID === 'function') return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export interface Attempt {
  sig: string;
  key: string;
}

/** The same attempt (same signature, e.g. the same name) keeps its key; anything else gets a fresh one. */
export function attemptFor(prev: Attempt | null, sig: string): Attempt {
  return prev && prev.sig === sig ? prev : { sig, key: newKey() };
}

const BELGRADE = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Belgrade',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** dd.MM.yyyy HH:mm in Europe/Belgrade, whatever zone the browser runs in. */
export function formatBelgrade(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const p = Object.fromEntries(BELGRADE.formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.day}.${p.month}.${p.year} ${p.hour}:${p.minute}`;
}
