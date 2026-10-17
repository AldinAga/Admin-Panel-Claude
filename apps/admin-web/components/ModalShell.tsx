'use client';

import { useEffect, useRef, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const SIZE = { sm: 'max-w-sm', md: 'max-w-md', lg: 'max-w-lg' } as const;

/**
 * The one place a dialog's backdrop and glass card live. Every dialog in the panel renders through it.
 *
 * - Portalled to <body>: a `position: fixed` element inside any ancestor with `backdrop-filter` or `transform`
 *   (every `.glass` card has the former) is positioned against that ancestor, not the viewport, so a dialog opened
 *   from inside a card would be clipped to it.
 * - With `onSubmit` the card is a <form> (role dialog on the form, as the form dialogs always were), otherwise a div.
 * - Escape does not close it, as before: several dialogs guard in-flight requests and one-time secrets.
 * - Focus moves into the card on mount, but only when nothing inside already took it (a dialog's `autoFocus` input
 *   runs first; stealing focus for the card would undo it).
 * - The card is `.glass` + `.modal-card` (globals.css) and its content scrolls in an inner box, so the specular rim
 *   stays put on a tall form.
 */
export function ModalShell({
  label,
  children,
  size = 'md',
  onSubmit,
  noValidate,
}: {
  label: string;
  children: ReactNode;
  size?: keyof typeof SIZE;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  noValidate?: boolean;
}) {
  const card = useRef<HTMLDivElement & HTMLFormElement>(null);
  useEffect(() => {
    const el = card.current;
    if (el && !el.contains(document.activeElement)) el.focus();
  }, []);

  // Dialogs only mount in response to client state, never during server rendering; this just keeps a stray server
  // render from touching `document`.
  if (typeof document === 'undefined') return null;

  const className = `glass modal-card outline-none ${SIZE[size]}`;
  const body = <div className="modal-scroll">{children}</div>;
  return createPortal(
    <div data-testid="modal-backdrop" className="modal-backdrop">
      {onSubmit ? (
        <form
          ref={card}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={label}
          noValidate={noValidate}
          onSubmit={onSubmit}
          className={className}
        >
          {body}
        </form>
      ) : (
        <div ref={card} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} className={className}>
          {body}
        </div>
      )}
    </div>,
    document.body
  );
}

export const secretBoxClass = 'secret-box';
export const inputClass = 'glass-input';
export const secondaryButtonClass = 'btn-glass';
export const primaryButtonClass = 'btn-glass-primary';
export const dangerButtonClass = 'btn-glass-danger';
/** Where a dialog's action buttons sit. */
export const actionsClass = 'flex justify-end gap-2';
