'use client';

import { useRef, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { ModalShell, actionsClass, inputClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';
import type { ApiKeyScope } from '@/lib/schemas';

const SCOPES: { id: ApiKeyScope; hint: string }[] = [
  { id: 'read', hint: 'Čitanje: klijenti, pretplate, instalacije, računi, uplate i audit.' },
  { id: 'write', hint: 'Obične izmene: novi proizvodi, otpremanje izvoda, probno alarmiranje.' },
  { id: 'sensitive', hint: 'Klijenti, cene i pretplate, instalacije, izdanja, operateri i sve radnje s novcem.' },
];

export interface ApiKeyRequest {
  name: string;
  scope: ApiKeyScope[];
  expiresInDays: number;
}

/** `onCreate` throws on a refusal (wrong code, lockout, too many keys); the form then stays open with the message. */
export function ApiKeyCreateDialog({
  onCreate,
  onCancel,
}: {
  onCreate: (request: ApiKeyRequest, totp: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [scope, setScope] = useState<ApiKeyScope[]>(['read']);
  const [days, setDays] = useState('90');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Ref guard: a double click submits twice before the disabled state renders, and would make two keys.
  const inFlight = useRef(false);

  const term = Number(days);
  const ready = name.trim() !== '' && scope.length > 0 && Number.isInteger(term) && term >= 1 && term <= 365 && /^\d{6}$/.test(code);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !ready) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      await onCreate({ name: name.trim(), scope: SCOPES.map((s) => s.id).filter((s) => scope.includes(s)), expiresInDays: term }, code);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ključ nije napravljen.');
    } finally {
      // A TOTP code is single-use, so it is never kept for a retry.
      setCode('');
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <ModalShell label="Novi MCP ključ" onSubmit={submit} noValidate>
      <h2>Novi MCP ključ</h2>
      <FormField label="Naziv" hint="Po njemu ćete ga prepoznati, na primer „Claude na laptopu“.">
        {(p) => <input {...p} autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />}
      </FormField>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Šta ključ sme</legend>
        {SCOPES.map((s) => (
          <label key={s.id} className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={scope.includes(s.id)}
              onChange={(e) => setScope((now) => (e.target.checked ? [...now, s.id] : now.filter((x) => x !== s.id)))}
              className="mt-1"
            />
            <span>
              <strong>{s.id}</strong> <span className="text-soft">{s.hint}</span>
            </span>
          </label>
        ))}
        <p className="text-xs text-soft">Opsezi su odvojeni: za čitanje i izmene označite svaki koji treba.</p>
      </fieldset>
      <FormField label="Rok u danima" hint="Od 1 do 365.">
        {(p) => (
          <input {...p} type="number" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} className={inputClass} />
        )}
      </FormField>
      <FormField label="Kod iz aplikacije za autentifikaciju" hint="Svaki kod važi jednom. Ako ste ga upravo iskoristili, sačekajte sledeći.">
        {(p) => (
          <input
            {...p}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            className={`${inputClass} tracking-widest`}
          />
        )}
      </FormField>
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className={actionsClass}>
        <button type="button" onClick={onCancel} disabled={pending} className={secondaryButtonClass}>
          Otkaži
        </button>
        <button type="submit" disabled={pending || !ready} className={primaryButtonClass}>
          Napravi ključ
        </button>
      </div>
    </ModalShell>
  );
}
