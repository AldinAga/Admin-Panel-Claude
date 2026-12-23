'use client';

import { FormField } from '@/components/FormField';
import { inputClass } from '@/components/ModalShell';

export const REASON_MAX = 500;

/** The API refuses a suspension or cancellation without a reason; any other status change may carry one. */
export const reasonRequired = (next: string, current: string | undefined) =>
  !!current && next !== current && (next === 'suspended' || next === 'cancelled');

/** The API takes a reason only as audit text: single line, no control characters, at most REASON_MAX characters. */
export const reasonIssue = (text: string): string | null =>
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f]/.test(text) ? 'Razlog ne sme imati nove redove ni kontrolne znakove.' : text.trim().length > REASON_MAX ? `Razlog može imati najviše ${REASON_MAX} karaktera.` : null;

/** Shown only while the chosen status differs from the saved one. */
export function StatusReasonField({
  value,
  onChange,
  required,
  error,
}: {
  value: string;
  onChange: (next: string) => void;
  required: boolean;
  error?: string | null;
}) {
  return (
    <FormField
      label={required ? 'Razlog (obavezno)' : 'Razlog (nije obavezno)'}
      error={error}
      hint="Upisuje se samo u Audit, ne ide na licencu ni klijentu. Ne unosite lične podatke koji nisu neophodni."
    >
      {(p) => (
        <input
          {...p}
          type="text"
          value={value}
          maxLength={REASON_MAX}
          required={required}
          onChange={(e) => onChange(e.target.value)}
          className={inputClass}
        />
      )}
    </FormField>
  );
}
