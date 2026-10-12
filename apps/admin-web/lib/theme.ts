/**
 * Theme resolution for the admin panel.
 *
 * Tailwind is configured with `darkMode: 'class'` (tailwind.config.js), so every
 * `dark:` utility in this app only activates when a `dark` class sits on an
 * ancestor of the markup — in practice `<html>`. That class is the single
 * source of truth: `globals.css` keys its `--foreground`/`--background`
 * variables off the same `.light`/`.dark` classes rather than off a
 * `prefers-color-scheme` media query, so the page chrome and the component
 * styling can never disagree about which theme is active.
 *
 * Precedence: an explicit choice the user made (persisted here) wins; with no
 * stored choice we follow the OS preference.
 */
export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'theme';

/** Reads a previously persisted explicit choice, if any. */
export function getStoredTheme(): Theme | null {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === 'light' || stored === 'dark' ? stored : null;
  } catch {
    // Private mode / blocked storage: fall back to the OS preference rather
    // than failing to render.
    return null;
  }
}

export function getSystemTheme(): Theme {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';
}

/** The theme to start from: explicit choice first, OS preference otherwise. */
export function resolveInitialTheme(): Theme {
  return getStoredTheme() ?? getSystemTheme();
}

/**
 * Puts the theme on `<html>`. Both classes are managed explicitly (rather than
 * only toggling `dark`) so the stylesheet can define `.light` and `.dark` as a
 * matched pair.
 */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  root.classList.remove('light', 'dark');
  root.classList.add(theme);
  root.style.colorScheme = theme;
}

export function persistTheme(theme: Theme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Nothing to do: the theme still applies for this page's lifetime.
  }
}
