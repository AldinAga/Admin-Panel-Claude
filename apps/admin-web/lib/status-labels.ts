// The API speaks lowercase status codes; operators read Serbian. Codes stay on
// the wire and are translated only at render time. An unknown code is shown
// as received rather than hidden, so a new server-side status is visible
// (if untranslated) instead of silently blank.

export type StatusTone = 'good' | 'warn' | 'bad' | 'neutral';

interface StatusInfo {
  label: string;
  tone: StatusTone;
}

const STATUSES: Record<string, StatusInfo> = {
  active: { label: 'Aktivna', tone: 'good' },
  pending: { label: 'Na čekanju', tone: 'warn' },
  retiring: { label: 'Povlači se', tone: 'warn' },
  retired: { label: 'Povučen', tone: 'neutral' },
  revoked: { label: 'Opozvana', tone: 'bad' },
  archived: { label: 'Arhivirana', tone: 'neutral' },
  trial: { label: 'Probna', tone: 'warn' },
  past_due: { label: 'Kasni plaćanje', tone: 'warn' },
  suspended: { label: 'Suspendovana', tone: 'bad' },
  cancelled: { label: 'Otkazana', tone: 'neutral' },
  // Phase 3: silent events, fleet warnings, release channels, update results, service states.
  silent: { label: 'Utihnula', tone: 'bad' },
  recovered: { label: 'Ponovo se javila', tone: 'good' },
  stale_backup: { label: 'Zastareo backup', tone: 'warn' },
  old_version: { label: 'Stara verzija', tone: 'warn' },
  lease_expiring: { label: 'Ističe zakup', tone: 'warn' },
  stable: { label: 'Stabilan', tone: 'good' },
  beta: { label: 'Beta', tone: 'warn' },
  succeeded: { label: 'Uspelo', tone: 'good' },
  failed: { label: 'Neuspelo', tone: 'bad' },
  rolled_back: { label: 'Vraćeno', tone: 'warn' },
  skipped: { label: 'Preskočeno', tone: 'neutral' },
  ok: { label: 'Radi', tone: 'good' },
  degraded: { label: 'Otežano', tone: 'warn' },
  down: { label: 'Ne radi', tone: 'bad' },
  // Phase 4: invoices, delivery channels, payments, bank lines. `pending` and `failed` are shared with the keys above.
  issued: { label: 'Izdata', tone: 'warn' },
  paid: { label: 'Plaćena', tone: 'good' },
  void: { label: 'Stornirana', tone: 'neutral' },
  credited: { label: 'Odobrena', tone: 'neutral' },
  overdue: { label: 'Dospela', tone: 'bad' },
  not_applicable: { label: 'Ne primenjuje se', tone: 'neutral' },
  sending: { label: 'Šalje se', tone: 'warn' },
  sent: { label: 'Poslata', tone: 'good' },
  ready: { label: 'Spremna', tone: 'good' },
  posted: { label: 'Proknjižena', tone: 'good' },
  reversed: { label: 'Poništena', tone: 'neutral' },
  unmatched: { label: 'Nepovezana', tone: 'warn' },
  suggested: { label: 'Predlog', tone: 'warn' },
  ignored: { label: 'Zanemarena', tone: 'neutral' },
  duplicate: { label: 'Duplikat', tone: 'neutral' },
  manual: { label: 'Ručno', tone: 'neutral' },
  bank_import: { label: 'Izvod', tone: 'neutral' },
  // Delivery errors stored on an invoice (invoice.sef_error, pdf_error, email_error).
  sef_not_configured: { label: 'SEF nije konfigurisan', tone: 'bad' },
  pdf_not_configured: { label: 'PDF nije podešen', tone: 'bad' },
  email_not_configured: { label: 'E-pošta nije podešena', tone: 'bad' },
  outcome_unknown: { label: 'Ishod nepoznat', tone: 'bad' },
  pdf_unavailable: { label: 'PDF nije dostupan', tone: 'bad' },
  provider_error: { label: 'Greška dobavljača', tone: 'bad' },
  invoice_void: { label: 'Faktura je stornirana', tone: 'neutral' },
  invoice_not_issued: { label: 'Faktura nije izdata', tone: 'warn' },
  sent_after_void: { label: 'Poslato nakon storniranja', tone: 'warn' },
};

/**
 * What the product's expiry mode does once a licence has run out, and how it is lifted. Shown beside the mode
 * on the product so "Zaključavanje" is never a bare word.
 */
export const EXPIRY_HELP: Record<string, string> = {
  hard_lock:
    'Zaključavanje: kad licenca istekne i prođe odlaganje, program odbija poslovne akcije. Skida se produžavanjem pretplate (dugme Produži na stranici pretplate); nova licenca otključava program pri sledećem osvežavanju.',
  safe_mode:
    'Siguran režim: posle isteka program dozvoljava samo radnje koje proizvod izričito označi kao bezbedne (na primer pregled i izvoz), ostalo je zaključano. Skida se produžavanjem pretplate.',
};

export function statusLabel(status: string | null | undefined): string {
  if (!status) return '—';
  return STATUSES[status]?.label ?? status;
}

const OUTCOME_HINT = {
  sef: 'proverite u SEF-u',
  pdf: 'proverite da li je PDF nastao',
  email: 'proverite dnevnik slanja, poruka je možda stigla',
  reminder: 'proverite dnevnik slanja, poruka je možda stigla',
} as const;

/** A delivery error as shown for one channel: `outcome_unknown` carries a hint that depends on where to look. */
export function deliveryErrorLabel(code: string, channel: keyof typeof OUTCOME_HINT): string {
  return code === 'outcome_unknown' ? `${statusLabel(code)}, ${OUTCOME_HINT[channel]}` : statusLabel(code);
}

export function statusTone(status: string | null | undefined): StatusTone {
  return (status && STATUSES[status]?.tone) || 'neutral';
}
