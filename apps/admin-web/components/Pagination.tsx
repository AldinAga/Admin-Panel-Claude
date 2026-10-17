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
export function Pagination({ nextCursor, canGoBack, onNext, onPrevious, isFetching = false, label }: PaginationProps) {
  const buttonClass = 'btn-glass btn-sm';

  return (
    <nav aria-label={`Straničenje – ${label}`} className="pager">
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
