'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { rightsPreviewSchema, type Catalogue, type LimitValue, type RightsPreviewResult } from '@/lib/schemas';

/** Body of `POST /subscriptions/preview`: exactly one of `subscriptionId` / `clientId`. */
export interface PreviewRequest {
  subscriptionId?: string;
  clientId?: string;
  planId: string;
  extraModules: string[];
  removedModules: string[];
  limitOverrides: Record<string, LimitValue>;
  status: string;
}

export type PreviewState =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'ok'; result: Extract<RightsPreviewResult, { ok: true }> }
  | { kind: 'refused'; code: string; detail: string }
  | { kind: 'error'; message: string };

export const PREVIEW_DEBOUNCE_MS = 400;

// Why the real create/PATCH would be refused, per code. The API `detail` is shown under it because it names
// the module or limit involved; a code not in this table shows the detail alone, as received, so a rule added
// to the API later is never swallowed.
const REFUSAL_TEXT: Record<string, string> = {
  module_dependency: 'Izabrani moduli zavise od modula koji nisu uključeni.',
  unknown_module: 'Izabran je modul koji ne postoji ili je povučen.',
  core_module_removed: 'Osnovni modul se ne može ukloniti.',
  unknown_limit: 'Izabran je tip limita koji ne postoji ili je povučen.',
  invalid_limit: 'Limit mora biti ceo broj ili neograničen.',
  invalid_status: 'Ovaj status nije dozvoljen za ovu pretplatu.',
  invalid_period: 'Kraj perioda mora biti posle početka perioda.',
  subscription_exists: 'Klijent već ima aktivnu pretplatu za ovaj proizvod.',
  subscription_not_found: 'Pretplata nije pronađena.',
  subscription_cancelled: 'Otkazana pretplata se ne može menjati.',
  plan_not_found: 'Plan nije pronađen.',
  plan_inactive: 'Plan nije aktivan i ne može se dodeliti.',
  plan_product_mismatch: 'Plan pripada drugom proizvodu od pretplate.',
  client_not_found: 'Klijent nije pronađen.',
  client_archived: 'Klijent je arhiviran i ne prihvata nove pretplate.',
  product_archived: 'Proizvod je arhiviran i ne prihvata nove pretplate.',
};

export function refusalReason(code: string, detail: string): { headline: string | null; detail: string } {
  return { headline: REFUSAL_TEXT[code] ?? null, detail };
}

export function formatLimit(value: LimitValue | undefined): string {
  return value === null || value === undefined ? 'neograničeno' : String(value);
}

/**
 * Live "what would this change do" panel. It asks the API after the inputs have been still for 400 ms and
 * reports its state to the form, which disables "Sačuvaj" unless the latest answer is `ok`.
 *
 * Only the newest request may write state: every input change and every unmount bumps a counter, and an answer
 * is applied only if the counter still equals the one its request was issued under. That also drops answers
 * that arrive while a newer change is still inside its debounce window.
 */
export function RightsPreview({
  request,
  catalogue,
  onStateChange,
}: {
  /** Null while there is nothing to ask about yet (no plan chosen). */
  request: PreviewRequest | null;
  catalogue: Pick<Catalogue, 'modules' | 'limitTypes'>;
  onStateChange: (state: PreviewState) => void;
}) {
  const [state, setState] = useState<PreviewState>(request ? { kind: 'pending' } : { kind: 'idle' });
  const latest = useRef(0);
  const report = useRef(onStateChange);
  report.current = onStateChange;
  const key = request ? JSON.stringify(request) : null;

  useEffect(() => {
    const mine = ++latest.current;
    if (key === null) {
      setState({ kind: 'idle' });
      return;
    }
    // Pending from the moment the inputs change, not from when the request leaves: "Sačuvaj" must not be
    // usable during the debounce window against an answer that no longer matches the form.
    setState({ kind: 'pending' });
    const timer = setTimeout(async () => {
      try {
        const result = await api('POST', 'subscriptions/preview', {
          body: JSON.parse(key) as PreviewRequest,
          schema: rightsPreviewSchema,
        });
        if (mine !== latest.current) return;
        setState(result.ok ? { kind: 'ok', result } : { kind: 'refused', code: result.code, detail: result.detail });
      } catch (err) {
        if (mine !== latest.current) return;
        setState({ kind: 'error', message: err instanceof Error ? err.message : 'Došlo je do greške.' });
      }
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      latest.current++;
    };
  }, [key]);

  useEffect(() => {
    report.current(state);
  }, [state]);

  const moduleName = (k: string) => catalogue.modules.find((m) => m.key === k)?.name ?? k;
  const limitName = (k: string) => {
    if (k === 'installations') return 'Instalacije';
    const t = catalogue.limitTypes.find((l) => l.key === k);
    return t ? (t.unit ? `${t.name} (${t.unit})` : t.name) : k;
  };

  return (
    <section aria-label="Pregled prava" className="space-y-2 rounded-lg border border-gray-200 p-4 text-sm dark:border-gray-700">
      <h3 className="font-medium">Pregled prava pre čuvanja</h3>
      {state.kind === 'idle' && <p className="text-gray-500">Izaberite plan da biste videli prava.</p>}
      {state.kind === 'pending' && (
        <p role="status" className="text-gray-500">
          Proveravam prava…
        </p>
      )}
      {state.kind === 'error' && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-2 text-red-800 dark:bg-red-900/30 dark:text-red-200">
          {state.message}
        </p>
      )}
      {state.kind === 'refused' && (
        <div role="alert" className="rounded-md border border-red-300 bg-red-50 p-2 text-red-800 dark:bg-red-900/30 dark:text-red-200">
          <p className="font-medium">Izmena se ne može sačuvati.</p>
          {refusalReason(state.code, state.detail).headline && <p>{refusalReason(state.code, state.detail).headline}</p>}
          {state.detail && state.detail !== refusalReason(state.code, state.detail).headline && <p>{state.detail}</p>}
        </div>
      )}
      {state.kind === 'ok' && (
        <div className="space-y-1">
          {state.result.grantDrifted && (
            <p className="text-amber-700 dark:text-amber-300">
              Katalog se promenio od izdavanja: trenutna prava su prikazana iz sačuvanih podataka.
            </p>
          )}
          <p>Dodati moduli: {state.result.added.length ? state.result.added.map(moduleName).join(', ') : '—'}</p>
          <p>Uklonjeni moduli: {state.result.removed.length ? state.result.removed.map(moduleName).join(', ') : '—'}</p>
          <p>
            Promenjeni limiti:{' '}
            {state.result.limitsChanged.length
              ? state.result.limitsChanged.map((k) => `${limitName(k)}: ${formatLimit(state.result.limits[k])}`).join(', ')
              : '—'}
          </p>
          <p>Pogođene instalacije: {state.result.affectedInstallations}</p>
        </div>
      )}
    </section>
  );
}

export default RightsPreview;
