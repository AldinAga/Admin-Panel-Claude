import { format, formatDistanceToNow, parseISO } from 'date-fns';
import { srLatn } from 'date-fns/locale';

// Dates arrive from the API as ISO strings; null/invalid input renders as a dash
// or the raw string rather than throwing in the middle of a table.

export function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  try {
    return format(parseISO(iso), 'dd.MM.yyyy HH:mm', { locale: srLatn });
  } catch {
    return iso;
  }
}

export function formatDate(iso?: string | null): string {
  if (!iso) return '—';
  try {
    return format(parseISO(iso), 'dd.MM.yyyy', { locale: srLatn });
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
