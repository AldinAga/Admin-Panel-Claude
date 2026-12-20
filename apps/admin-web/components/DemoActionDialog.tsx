'use client';

import { useEffect, useRef, useState } from 'react';
import type { DemoTenant } from '@/lib/demo';
import { ModalShell, actionsClass, dangerButtonClass, inputClass, secondaryButtonClass } from '@/components/ModalShell';

const btn = 'min-h-[40px]';

/**
 * Confirmation for the two destructive demo actions. Reset asks once (focus starts on "Odustani"); delete also makes
 * the operator type the demo's name before the button works. While the request runs both buttons are disabled and the
 * dialog says so: create/reset are synchronous on the server and can take a while.
 */
export function DemoActionDialog({
  kind,
  tenant,
  busy,
  onConfirm,
  onCancel,
}: {
  kind: 'reset' | 'delete';
  tenant: DemoTenant;
  busy: boolean;
  /** The typed name is handed over (delete only): the BFF checks it again against cloud-api's list. */
  onConfirm: (typed: string) => void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState('');
  const isDelete = kind === 'delete';
  const cancelRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  // Explicit, not autoFocus: this runs after ModalShell's own effect (children first), so it wins even when React's
  // StrictMode (dev) re-runs the effects and ModalShell would otherwise leave focus on the card.
  useEffect(() => {
    (isDelete ? nameRef : cancelRef).current?.focus();
  }, [isDelete]);
  const title = isDelete ? 'Obrisati demo restoran?' : 'Resetovati demo restoran?';
  const canConfirm = !busy && (!isDelete || typed === tenant.name);

  return (
    <ModalShell label={title}>
      <h2>{title}</h2>
      <p className="text-sm font-medium">{tenant.name}</p>
      {isDelete ? (
        <>
          <p className="text-sm">Briše se ceo demo, ne može da se vrati.</p>
          <div className="space-y-1">
            <label htmlFor="demo-delete-name" className="block text-sm font-medium">
              {`Upišite naziv „${tenant.name}“ da biste potvrdili`}
            </label>
            <input
              id="demo-delete-name"
              ref={nameRef}
              autoComplete="off"
              value={typed}
              disabled={busy}
              onChange={(e) => setTyped(e.target.value)}
              className={inputClass}
            />
          </div>
        </>
      ) : (
        <p className="text-sm">
          Briše sve porudžbine, plaćanja, zaposlene i meni ovog demoa i pravi nove, sa novom lozinkom i PIN-ovima. Uparena kasa ostaje upareno.
          Prijava na demo je nova posle reseta.
        </p>
      )}
      {busy && (
        <p role="status" className="text-sm text-soft">
          {isDelete ? 'Brisanje u toku...' : 'Resetovanje u toku...'}
        </p>
      )}
      <div className={actionsClass}>
        <button type="button" ref={cancelRef} onClick={onCancel} disabled={busy} className={`${secondaryButtonClass} ${btn}`}>
          Odustani
        </button>
        <button type="button" onClick={() => onConfirm(typed)} disabled={!canConfirm} aria-busy={busy} className={`${dangerButtonClass} ${btn}`}>
          {isDelete ? 'Obriši' : 'Resetuj'}
        </button>
      </div>
    </ModalShell>
  );
}
