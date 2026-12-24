import { format, formatDistanceToNow, parseISO } from 'date-fns';
import { srLatn } from 'date-fns/locale';
import { getPrefs } from '@/lib/prefs';

// Dates arrive from the API as ISO strings; null/invalid input renders as a dash
// or the raw string rather than throwing in the middle of a table.

const DATE_PATTERNS = { dmy: 'dd.MM.yyyy', long: 'd. MMM yyyy.', iso: 'yyyy-MM-dd' } as const;
const datePattern = () => DATE_PATTERNS[getPrefs().dateFormat];

export function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  try {
    return format(parseISO(iso), `${datePattern()} HH:mm`, { locale: srLatn });
  } catch {
    return iso;
  }
}

const BELGRADE_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Belgrade', year: 'numeric', month: '2-digit', day: '2-digit' });

/** The calendar day (YYYY-MM-DD) in Belgrade, the day the server counts in; the browser clock's zone does not matter. */
export function belgradeDay(date: Date = new Date()): string {
  return BELGRADE_DAY.format(date);
}

export function formatDate(iso?: string | null): string {
  if (!iso) return '—';
  try {
    // A timestamp is shown as its Belgrade day; a bare date is already a calendar day.
    const day = iso.includes('T') ? belgradeDay(parseISO(iso)) : iso;
    return format(parseISO(day), datePattern(), { locale: srLatn });
  } catch {
    return iso;
  }
}

export function formatRelative(iso?: string | null): string {
  if (!iso) return '—';
  try {
    return formatDistanceToNow(parseISO(iso), { addSuffix: true, locale: srLatn });
  } catch {
    return iso;
  }
}

/**
 * Activation codes are 10 characters; operators read them aloud and copy them from paper, so they are shown as
 * 5+5. Display only: the clipboard and the API always get the code exactly as issued (the API ignores dashes anyway).
 */
export function groupActivationCode(code: string): string {
  return code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

/** 12-character owner-invite code as 4+4+4 for reading aloud; display only, the value itself is never altered. */
export function groupInviteCode(code: string): string {
  return code.length === 12 ? `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}` : code;
}
