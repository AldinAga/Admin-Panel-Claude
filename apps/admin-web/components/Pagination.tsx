'use client';

interface PaginationProps {
  /** Cursor of the next page from the API envelope; `null` means this is the last page. */
  nextCursor: string | null;
  /** Whether an earlier page exists (the caller keeps the cursor history). */
  canGoBack: boolean;
  onNext: (cursor: string) => void;
  onPrevious: () => void;
  /** True while a page is in flight, so the controls cannot be double-fired. */
  isFetching?: boolean;
  /** Accessible name for the <nav>, e.g. "Klijenti". */
  label: string;
}

/**
 * Footer pagination for cursor-based list endpoints. The API gives no total or
 * page numbers, only "is there a next page", so that is all this shows.
 */
export function Pagination({
  nextCursor,
  canGoBack,
  onNext,
  onPrevious,
  isFetching = false,
  label,
}: PaginationProps) {
  const buttonClass =
    'rounded border border-gray-300 px-3 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600';

  return (
    <nav
      aria-label={`Straničenje – ${label}`}
      className="flex items-center justify-end gap-2 border-t border-gray-200 p-4 dark:border-gray-700"
    >
      <button type="button" disabled={!canGoBack || isFetching} onClick={onPrevious} className={buttonClass}>
        Prethodna
      </button>
      <button
        type="button"
        disabled={nextCursor === null || isFetching}
        onClick={() => nextCursor !== null && onNext(nextCursor)}
        className={buttonClass}
      >
        Sledeća
      </button>
    </nav>
  );
}

export default Pagination;
