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
export function DataState({ isLoading, error, isEmpty, emptyMessage = 'Nema podataka.', onRetry, children }: DataStateProps) {
  if (isLoading) {
    return (
      <div role="status" className="state-loading">
        <div className="spinner" aria-hidden="true" />
        <span>Učitavanje...</span>
      </div>
    );
  }

  // 403 is not an outage: the operator's role simply does not cover this screen, so say that instead of
  // showing the raw API message in a red failure box. The UI hides what it can, but admin-api stays the source of truth.
  if (error instanceof ApiError && error.status === 403) {
    return (
      <div role="alert" className="notice notice-warn">
        <p className="notice-title">Nemate dozvolu</p>
        <p>Vaša uloga nema pristup ovom delu. Obratite se vlasniku naloga.</p>
      </div>
    );
  }

  if (error) {
    return (
      <div role="alert" className="notice notice-danger">
        <p className="notice-title">Podaci nisu učitani</p>
        <p>{errorMessage(error)}</p>
        {onRetry && (
          <button type="button" onClick={onRetry} className="btn-glass mt-3">
            Pokušaj ponovo
          </button>
        )}
      </div>
    );
  }

  if (isEmpty) {
    return <p className="empty-state">{emptyMessage}</p>;
  }

  return <>{children}</>;
}

export default DataState;
