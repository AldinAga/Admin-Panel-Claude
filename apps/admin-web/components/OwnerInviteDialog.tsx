'use client';

import { useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import { ModalShell, actionsClass, inputClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';
import { OneTimeSecret } from '@/components/OneTimeSecret';
import { issueOwnerInvite } from '@/hooks/useOwnerInvite';
import { formatDateTime, groupInviteCode } from '@/lib/format';
import type { OwnerInviteIssued } from '@/lib/schemas';

// Same shape check admin-api applies; the API stays the authority.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Three steps: the owner's e-mail, a fresh TOTP, then the invite code shown once. The code lives only in this
 * component's state and in OneTimeSecret (never in a query or mutation cache), so closing the dialog makes it
 * unrecoverable. A new invite replaces any earlier one, which the operator is told before the code is requested.
 */
export function OwnerInviteDialog({ subscriptionId, onClose }: { subscriptionId: string; onClose: () => void }) {
  const [email, setEmail] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [confirmedEmail, setConfirmedEmail] = useState<string | null>(null);
  const [issued, setIssued] = useState<OwnerInviteIssued | null>(null);

  if (issued) {
    return (
      <OneTimeSecret
        key={issued.expiresAt}
        value={issued.code}
        label="Pozivnica za vlasnika"
        format={groupInviteCode}
        note={`Pozivnica za ${confirmedEmail} važi 72 sata (do ${formatDateTime(issued.expiresAt)}) i može se iskoristiti samo jednom. Prethodna pozivnica za ovu pretplatu više ne važi.`}
        onClose={onClose}
      />
    );
  }

  if (confirmedEmail !== null) {
    return (
      <FreshTotpDialog
        open
        title="Potvrda pozivnice za vlasnika"
        onCancel={onClose}
        onConfirm={async (totp) => {
          setIssued(await issueOwnerInvite(subscriptionId, confirmedEmail, totp));
        }}
      />
    );
  }

  function next(event: FormEvent) {
    event.preventDefault();
    const trimmed = email.trim();
    if (!EMAIL.test(trimmed) || trimmed.length > 254) return setEmailError('Unesite ispravnu email adresu.');
    setEmailError(null);
    setConfirmedEmail(trimmed);
  }

  return (
    <ModalShell label="Pozivnica za vlasnika" noValidate onSubmit={next}>
      <h2>Pozivnica za vlasnika</h2>
      <p className="text-soft text-sm">
        Vlasnik lokala dobija jednokratni kod kojim sam postavlja lozinku. Nova pozivnica poništava prethodnu.
      </p>
      <FormField label="Email vlasnika" error={emailError}>
        {(p) => (
          <input {...p} type="email" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} className={inputClass} />
        )}
      </FormField>
      <div className={actionsClass}>
        <button type="button" onClick={onClose} className={secondaryButtonClass}>
          Otkaži
        </button>
        <button type="submit" className={primaryButtonClass}>
          Nastavi
        </button>
      </div>
    </ModalShell>
  );
}
