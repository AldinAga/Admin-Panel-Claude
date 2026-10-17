'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/**
 * Backdrop + card for modal dialogs.
 *
 * Why it spells the colours out: the shadcn-style tokens the older dialogs used (`bg-background`, `bg-muted`,
 * `bg-primary`) are not defined in tailwind.config.ts, so those classes generate no CSS and the card rendered
 * transparent with the page showing through. This uses the theme's real tokens (white / gray-900, light and dark).
 * Like the other dialogs, Escape does not close it; focus moves into the card on mount.
 */
export function ModalShell({ label, children }: { label: string; children: ReactNode }) {
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    card.current?.focus();
  }, []);

  return (
    <div data-testid="modal-backdrop" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <div
        ref={card}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto rounded-xl border border-gray-200 bg-white p-6 text-gray-900 shadow-2xl outline-none dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
      >
        {children}
      </div>
    </div>
  );
}

export const secretBoxClass =
  'block select-all break-all rounded-md border border-gray-200 bg-gray-100 px-3 py-2 font-mono text-sm text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100';
export const secondaryButtonClass =
  'rounded-md border border-gray-300 px-3 py-2 text-sm hover:bg-gray-100 dark:border-gray-600 dark:hover:bg-gray-800';
export const primaryButtonClass = 'rounded-md bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700';
