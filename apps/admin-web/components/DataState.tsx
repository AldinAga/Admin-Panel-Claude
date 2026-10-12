'use client';

import type { ReactNode } from 'react';
import { ApiError } from '@/lib/api';

interface DataStateProps {
  isLoading: boolean;
  /** Anything thrown by a query; its `message` is shown exactly as received. */
  error: unknown;
  isEmpty: boolean;
  emptyMessage?: string;
  onRetry?: () => void;
  children: ReactNode;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'Došlo je do greške.';
}

/**
 * One place that decides what a list screen shows. The error branch is a red
 * alert on purpose: a failed request must never look like "nema podataka",
 * because an operator would read an outage as an empty fleet.
 */
export function DataState({
  isLoading,
  error,
  isEmpty,
  emptyMessage = 'Nema podataka.',
  onRetry,
  children,
}: DataStateProps) {
  if (isLoading) {
    return (
      <div role="status" className="flex items-center justify-center gap-3 py-12 text-gray-500 dark:text-gray-400">
        <div className="h-6 w-6 animate-spin rounded-full border-4 border-primary-200 border-t-primary-600" />
        <span>Učitavanje...</span>
      </div>
    );
  }

  // 403 is not an outage: the operator's role simply does not cover this screen, so say that instead of
  // showing the raw API message in a red failure box. The UI hides what it can, but admin-api stays the source of truth.
  if (error instanceof ApiError && error.status === 403) {
    return (
      <div role="alert" className="rounded-lg border-2 border-amber-400 bg-amber-50 p-6 dark:border-amber-600 dark:bg-amber-900/30">
        <p className="font-bold text-amber-900 dark:text-amber-200">Nemate dozvolu</p>
        <p className="mt-1 text-sm text-amber-800 dark:text-amber-300">Vaša uloga nema pristup ovom delu. Obratite se vlasniku naloga.</p>
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className="rounded-lg border-2 border-red-400 bg-red-50 p-6 dark:border-red-600 dark:bg-red-900/30"
      >
        <p className="font-bold text-red-900 dark:text-red-200">Podaci nisu učitani</p>
        <p className="mt-1 text-sm text-red-800 dark:text-red-300">{errorMessage(error)}</p>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700"
          >
            Pokušaj ponovo
          </button>
        )}
      </div>
    );
  }

  if (isEmpty) {
    return <p className="py-12 text-center text-gray-500 dark:text-gray-400">{emptyMessage}</p>;
  }

  return <>{children}</>;
}

export default DataState;
