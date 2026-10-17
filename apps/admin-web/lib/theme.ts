/**
 * Theme resolution for the admin panel.
 *
 * Three user-facing modes: `system` (follow the OS, the default), `light`, `dark`.
 *
 * Two things are written to <html>, for two different consumers:
 *  - the `dark` class, derived from the RESOLVED theme. Tailwind runs with
 *    `darkMode: 'class'`, so every `dark:` utility in the app (and the token set
 *    in globals.css) keys off it. This works for all three modes, including
 *    `system`, where the class is computed from `prefers-color-scheme` and kept
 *    current by ThemeProvider.
 *  - `data-theme="light|dark"`, only when the user chose explicitly. Its absence
 *    is the honest statement "no override, the OS decides" (and is what the
 *    approved prototype does), which is useful for debugging and for any CSS
 *    that wants to tell a chosen theme from an inherited one.
 *
 * The inline pre-hydration script (app/theme-script.tsx) duplicates this logic
 * as a string, because it must run before any bundle loads; keep them in step.
 */
export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

/** Same key as the approved prototype. */
export const THEME_STORAGE_KEY = 'lg-theme';

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** Reads the remembered mode; `system` when nothing (valid) is stored. */
export function getStoredMode(): ThemeMode {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(stored) ? stored : 'system';
  } catch {
    // Private mode / blocked storage: follow the OS rather than failing to render.
    return 'system';
  }
}

export const DARK_QUERY = '(prefers-color-scheme: dark)';

export function getSystemTheme(): ResolvedTheme {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(DARK_QUERY).matches
    ? 'dark'
    : 'light';
}

export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? getSystemTheme() : mode;
}

export function applyTheme(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  if (mode === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', mode);
  root.style.colorScheme = resolved;
  return resolved;
}

export function persistMode(mode: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Nothing to do: the theme still applies for this page's lifetime.
  }
}
