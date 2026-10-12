import { THEME_STORAGE_KEY } from '@/lib/theme';

/**
 * Applies the theme class to <html> BEFORE the first paint.
 *
 * This has to be an inline, render-blocking script rather than an effect: the
 * server has no way to know which theme this browser resolved to, so markup
 * always ships themeless. If the class were only added after hydration, every
 * load would paint the default theme first and then snap to the real one — the
 * classic flash of wrong theme, at its worst for a user whose choice is dark.
 *
 * Deliberately duplicates (rather than imports) the resolution logic from
 * lib/theme.ts, because this string executes before any bundle has loaded. The
 * storage key is imported so the two cannot drift apart on the part that
 * actually has to match.
 */
const script = `
(function () {
  try {
    var stored = null;
    try { stored = window.localStorage.getItem('${THEME_STORAGE_KEY}'); } catch (e) {}
    var theme =
      stored === 'light' || stored === 'dark'
        ? stored
        : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
    var root = document.documentElement;
    root.classList.remove('light', 'dark');
    root.classList.add(theme);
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
