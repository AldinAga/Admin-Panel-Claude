'use client';

import { useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import { OneTimeSecret } from '@/components/OneTimeSecret';
import { issueOwnerInvite } from '@/hooks/useOwnerInvite';
import { formatDateTime, groupInviteCode } from '@/lib/format';
import type { OwnerInviteIssued } from '@/lib/schemas';

const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800';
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <form
        noValidate
        role="dialog"
        aria-modal="true"
        aria-label="Pozivnica za vlasnika"
        onSubmit={next}
        className="w-full max-w-md space-y-4 rounded-xl border border-gray-200 bg-white p-6 text-gray-900 shadow-2xl dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
      >
        <h2 className="text-lg font-semibold">Pozivnica za vlasnika</h2>
        <p className="text-sm text-gray-600 dark:text-gray-400">
          Vlasnik lokala dobija jednokratni kod kojim sam postavlja lozinku. Nova pozivnica poništava prethodnu.
        </p>
        <FormField label="Email vlasnika" error={emailError}>
          {(p) => <input {...p} type="email" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} className={inputClass} />}
        </FormField>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-md border px-3 py-2 text-sm">
            Otkaži
          </button>
          <button type="submit" className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white">
            Nastavi
          </button>
        </div>
      </form>
    </div>
  );
}
