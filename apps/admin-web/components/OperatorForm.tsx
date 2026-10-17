'use client';

import { useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import type { NewOperatorInput } from '@/hooks/useOperators';
import { ApiError } from '@/lib/api';
import { ROLE_KEYS, roleLabel } from '@/lib/role-labels';
import type { Operator } from '@/lib/schemas';

export interface OperatorChanges {
  roles?: string[];
  status?: 'active' | 'disabled';
}

type Props =
  | { operator: null; onSubmit: (input: NewOperatorInput, totp: string) => Promise<void>; onClose: () => void }
  | { operator: Operator; onSubmit: (changes: OperatorChanges, totp: string) => Promise<void>; onClose: () => void };

const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800';
// Mirrors admin-api's own minimum; the API stays the authority, this only saves a round trip and a TOTP code.
const MIN_PASSWORD_LENGTH = 12;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Create or edit an operator. Two steps like RevokeDialog: the form, then a fresh TOTP (admin-api demands one for
 * both). A refusal that a new code cannot fix (`email_taken`, `last_owner`, a validation message) sends the
 * operator back to the form with the API's message; only `totp_required` keeps the code dialog open.
 */
export function OperatorForm(props: Props) {
  const { operator, onClose } = props;
  const editing = operator !== null;
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [roles, setRoles] = useState<string[]>(operator?.roles ?? []);
  const [status, setStatus] = useState<'active' | 'disabled'>(operator?.status === 'disabled' ? 'disabled' : 'active');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  // What the code dialog confirms; fixed at the moment the form was validated.
  const [pending, setPending] = useState<NewOperatorInput | OperatorChanges | null>(null);

  // A role the operator holds that this UI does not know is still shown, so saving cannot silently drop it.
  const offered = [...new Set([...ROLE_KEYS, ...(operator?.roles ?? [])])];

  function toggleRole(role: string) {
    setRoles((current) => (current.includes(role) ? current.filter((r) => r !== role) : [...current, role]));
  }

  function next(event: FormEvent) {
    event.preventDefault();
    const found: Record<string, string> = {};
    if (!editing) {
      if (!EMAIL.test(email.trim())) found.email = 'Unesite ispravnu e-poštu.';
      if (!name.trim()) found.name = 'Ime je obavezno.';
      if (password.length < MIN_PASSWORD_LENGTH) found.password = `Lozinka mora imati najmanje ${MIN_PASSWORD_LENGTH} znakova.`;
    }
    if (roles.length === 0) found.roles = 'Izaberite bar jednu ulogu.';

    let payload: NewOperatorInput | OperatorChanges | null = null;
    if (Object.keys(found).length === 0) {
      if (editing) {
        const changes: OperatorChanges = {};
        if (!sameSet(roles, operator.roles)) changes.roles = roles;
        if (status !== operator.status) changes.status = status;
        if (Object.keys(changes).length === 0) found.form = 'Nema izmena za čuvanje.';
        else payload = changes;
      } else {
        payload = { email: email.trim(), name: name.trim(), password, roles };
      }
    }
    setErrors(found);
    setFormError(null);
    if (payload) {
      setPending(payload);
      setConfirming(true);
    }
  }

  async function confirm(totp: string) {
    if (!pending) return;
    try {
      await (props.onSubmit as (p: typeof pending, totp: string) => Promise<void>)(pending, totp);
    } catch (err) {
      if (err instanceof ApiError && err.code !== 'totp_required') {
        // A fresh code cannot fix this: back to the form, message exactly as the API worded it.
        setFormError(err.message);
        setConfirming(false);
        return;
      }
      throw err;
    }
    onClose();
  }

  const title = editing ? 'Izmena operatera' : 'Novi operater';
  return (
    <>
      {!confirming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <form
            noValidate
            role="dialog"
            aria-modal="true"
            aria-label={title}
            onSubmit={next}
            className="max-h-full w-full max-w-md space-y-4 overflow-y-auto rounded-xl border border-gray-200 bg-white p-6 text-gray-900 shadow-2xl dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
          >
            <h2 className="text-lg font-semibold">{title}</h2>
            {editing ? (
              <p className="text-sm text-gray-600 dark:text-gray-300">
                {operator.displayName} ({operator.email})
              </p>
            ) : (
              <>
                <FormField label="E-pošta" error={errors.email}>
                  {(p) => <input {...p} type="text" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} />}
                </FormField>
                <FormField label="Ime" error={errors.name}>
                  {(p) => <input {...p} value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />}
                </FormField>
                {/* Neither "temporary" nor "changed after the first login": the API has no password-change
                    endpoint and the panel no such screen, so this password stays until that exists. */}
                <FormField
                  label="Lozinka"
                  error={errors.password}
                  hint={`Najmanje ${MIN_PASSWORD_LENGTH} znakova. Promena lozinke u panelu još ne postoji, pa operater ovu lozinku zadržava; predajte je bezbednim putem.`}
                >
                  {(p) => (
                    <input {...p} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className={inputClass} />
                  )}
                </FormField>
              </>
            )}
            <fieldset className="space-y-1">
              <legend className="text-sm font-medium">Uloge</legend>
              {offered.map((role) => (
                <label key={role} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={roles.includes(role)} onChange={() => toggleRole(role)} />
                  {roleLabel(role)}
                </label>
              ))}
              {errors.roles && (
                <p role="alert" className="text-sm text-red-600">
                  {errors.roles}
                </p>
              )}
            </fieldset>
            {editing && (
              <FormField label="Status">
                {(p) => (
                  <select {...p} value={status} onChange={(e) => setStatus(e.target.value as 'active' | 'disabled')} className={inputClass}>
                    <option value="active">Aktivan</option>
                    <option value="disabled">Onemogućen</option>
                  </select>
                )}
              </FormField>
            )}
            {(errors.form || formError) && (
              <p role="alert" className="text-sm text-red-600">
                {errors.form ?? formError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={onClose} className="rounded-md border px-3 py-2 text-sm">
                Otkaži
              </button>
              <button type="submit" className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700">
                Nastavi
              </button>
            </div>
          </form>
        </div>
      )}
      <FreshTotpDialog
        open={confirming}
        title="Potvrda izmene operatera"
        // Back to the form rather than closing, so what was typed is not lost.
        onCancel={() => setConfirming(false)}
        onConfirm={confirm}
      />
    </>
  );
}

export default OperatorForm;
