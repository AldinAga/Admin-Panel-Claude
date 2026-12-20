'use client';

import { useEffect, useRef, useState } from 'react';
import { copyText } from '@/lib/clipboard';
import type { DemoCredentials } from '@/lib/demo';
import { ModalShell, actionsClass, inputClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';

const btn = 'min-h-[40px]';

/**
 * The one-time sign-in data of a demo restaurant (owner e-mail, password, employee PINs).
 *
 * The values exist only in the props the page holds in component state while this is open: nothing here writes them to
 * localStorage, sessionStorage, the URL, a query cache or the console. Closing it makes the page drop them, and there
 * is no way to show them again (a reset makes new ones). The inputs carry autocomplete="off" so a browser does not
 * offer to save the password.
 */
export function DemoCredentialsPanel({ credentials, title, onClose }: { credentials: DemoCredentials; title: string; onClose: () => void }) {
  const [copied, setCopied] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy(id: string, value: string) {
    const ok = await copyText(value);
    setFailed(!ok);
    setCopied(ok ? id : null);
    clearTimeout(timer.current);
    if (ok) timer.current = setTimeout(() => setCopied(null), 1500);
  }

  const copyButton = (id: string, what: string, value: string, compact = false) => (
    <button
      type="button"
      className={`${secondaryButtonClass} ${btn} ${compact ? '!px-3' : ''}`}
      aria-label={`Kopiraj ${what}`}
      onClick={() => void copy(id, value)}
    >
      {copied === id ? 'Kopirano' : 'Kopiraj'}
    </button>
  );

  return (
    <ModalShell label={title} size="lg">
      <h2>{title}</h2>
      <p role="note" className="text-sm font-medium text-warn-strong">
        Ovo se prikazuje samo jednom. Sačuvajte podatke pre zatvaranja prozora.
      </p>
      <div className="space-y-3">
        <div className="space-y-1">
          <label htmlFor="demo-owner-email" className="block text-sm font-medium">
            E-pošta vlasnika
          </label>
          <div className="flex gap-2">
            <input id="demo-owner-email" readOnly autoComplete="off" value={credentials.ownerEmail} className={`${inputClass} flex-1`} />
            {copyButton('email', 'e-poštu', credentials.ownerEmail)}
          </div>
        </div>
        <div className="space-y-1">
          <label htmlFor="demo-owner-password" className="block text-sm font-medium">
            Lozinka
          </label>
          <div className="flex gap-2">
            <input id="demo-owner-password" readOnly autoComplete="off" value={credentials.password} className={`${inputClass} flex-1 font-mono`} />
            {copyButton('password', 'lozinku', credentials.password)}
          </div>
        </div>
      </div>
      <div className="data-scroll">
        <table aria-label="Zaposleni" className="data-table !min-w-0 text-sm [&_td]:!px-2 [&_th]:!px-2">
          <thead>
            <tr>
              <th scope="col">Kod</th>
              <th scope="col">Ime</th>
              <th scope="col">Uloga</th>
              <th scope="col">PIN</th>
            </tr>
          </thead>
          <tbody>
            {credentials.employees.map((e) => (
              <tr key={e.code}>
                <td>{e.code}</td>
                <td>{e.name}</td>
                <td>{e.role}</td>
                <td>
                  <div className="flex items-center gap-2">
                    <span data-pin className="font-mono">
                      {e.pin}
                    </span>
                    {copyButton(`pin-${e.code}`, `PIN za ${e.name}`, e.pin, true)}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p role="status" className="text-sm text-soft">
        {copied ? 'Kopirano.' : ''}
      </p>
      {failed && (
        <p role="alert" className="text-sm text-error">
          Kopiranje nije uspelo. Označite tekst i kopirajte ga ručno (Ctrl+C).
        </p>
      )}
      <div className={actionsClass}>
        <button type="button" className={`${primaryButtonClass} ${btn}`} onClick={onClose}>
          Zatvori
        </button>
      </div>
    </ModalShell>
  );
}
