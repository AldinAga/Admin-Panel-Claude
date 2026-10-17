/**
 * Copies text to the clipboard; resolves true on success, false when nothing worked.
 *
 * Why the fallback: staging is served over plain HTTP (http://192.168.1.199:3100), where `navigator.clipboard` is
 * undefined because the Clipboard API requires a secure context. `document.execCommand('copy')` on a temporary
 * off-screen textarea still works there. The text is never logged or stored; the textarea is removed again.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof window !== 'undefined' && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permission denied or document not focused: try the legacy path below.
    }
  }
  return legacyCopy(text);
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.left = '-1000px';
  area.style.opacity = '0';
  const previouslyFocused = document.activeElement as HTMLElement | null;
  document.body.appendChild(area);
  try {
    area.focus();
    area.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(area);
    // Give focus back so keyboard users stay inside the dialog.
    previouslyFocused?.focus?.();
  }
}

/** Selects all text inside an element so the user can finish with Ctrl+C when automatic copying failed. */
export function selectElementText(element: HTMLElement | null): void {
  if (!element || typeof window === 'undefined') return;
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
}
