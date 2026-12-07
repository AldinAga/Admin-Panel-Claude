import { THEME_STORAGE_KEY } from '@/lib/theme';

/**
 * Applies the theme to <html> BEFORE the first paint.
 *
 * This has to be an inline, render-blocking script rather than an effect: the
 * server has no way to know which theme this browser resolved to, so markup
 * always ships themeless. If the class were only added after hydration, every
 * load would paint the default theme first and then snap to the real one — the
 * classic flash of wrong theme, at its worst for a user whose choice is dark.
 *
 * Same rules as lib/theme.ts applyTheme: the `dark` class follows the RESOLVED
 * theme (system → prefers-color-scheme), `data-theme` is set only for an
 * explicit light/dark choice. Deliberately duplicated rather than imported,
 * because this string executes before any bundle has loaded; the storage key
 * is imported so the part that actually has to match cannot drift.
 */
const script = `
(function () {
  try {
    var stored = null;
    try {
      stored = window.localStorage.getItem('${THEME_STORAGE_KEY}');
      // Before the redesign the choice lived under "theme"; until lib/theme.ts migrates it, honour it here so an
      // upgraded browser does not paint the system theme first. lg-theme, even "system", always wins.
      if (stored === null) stored = window.localStorage.getItem('theme');
    } catch (e) {}
    // Light is the default whatever the OS prefers; only an explicit "system" follows it.
    var explicit = stored === 'light' || stored === 'dark' ? stored : null;
    var theme =
      explicit ||
      (stored === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light');
    var root = document.documentElement;
    root.classList.toggle('dark', theme === 'dark');
    if (stored === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', explicit || 'light');
    root.style.colorScheme = theme;
  } catch (e) {
    // Never let theming break the page: an unstyled-but-working panel beats a
    // blank one.
  }
})();
`;

export default function ThemeScript() {
  return <script dangerouslySetInnerHTML={{ __html: script }} />;
}
