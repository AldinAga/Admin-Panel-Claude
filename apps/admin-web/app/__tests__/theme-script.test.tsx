import { renderToStaticMarkup } from 'react-dom/server';
import ThemeScript from '../theme-script';

/** Runs the pre-hydration script exactly as the browser would, against jsdom's <html>. */
function runScript() {
  const html = renderToStaticMarkup(<ThemeScript />);
  const code = html.replace(/^<script>/, '').replace(/<\/script>$/, '');
  // The markup is HTML-escaped by React only for attribute text; innerHTML is verbatim.
  new Function(code)();
}

function stubSystem(dark: boolean) {
  window.matchMedia = ((q: string) => ({
    matches: dark && q.includes('dark'),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

const root = () => document.documentElement;

describe('theme-script (pre-hydration)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    root().className = '';
    root().removeAttribute('data-theme');
    root().style.colorScheme = '';
  });

  it('with nothing stored is light even when the OS prefers dark', () => {
    stubSystem(true);
    runScript();
    expect(root()).not.toHaveClass('dark');
    expect(root()).toHaveAttribute('data-theme', 'light');
    expect(root().style.colorScheme).toBe('light');
  });

  it('stored "system" follows the OS and leaves data-theme absent', () => {
    stubSystem(true);
    window.localStorage.setItem('lg-theme', 'system');
    runScript();
    expect(root()).toHaveClass('dark');
    expect(root()).not.toHaveAttribute('data-theme');
    expect(root().style.colorScheme).toBe('dark');
  });

  it('stored "system" on a light OS stays light', () => {
    stubSystem(false);
    window.localStorage.setItem('lg-theme', 'system');
    runScript();
    expect(root()).not.toHaveClass('dark');
    expect(root()).not.toHaveAttribute('data-theme');
  });

  it('an explicit stored choice wins over the OS and sets data-theme', () => {
    stubSystem(true);
    window.localStorage.setItem('lg-theme', 'light');
    runScript();
    expect(root()).not.toHaveClass('dark');
    expect(root()).toHaveAttribute('data-theme', 'light');
    expect(root().style.colorScheme).toBe('light');
  });

  it('ignores garbage in storage', () => {
    stubSystem(false);
    window.localStorage.setItem('lg-theme', 'purple');
    runScript();
    expect(root()).not.toHaveClass('dark');
    expect(root()).toHaveAttribute('data-theme', 'light');
  });
});

describe('theme-script: the pre-redesign `theme` key', () => {
  beforeEach(() => {
    window.localStorage.clear();
    root().className = '';
    root().removeAttribute('data-theme');
    root().style.colorScheme = '';
  });

  it('is used when lg-theme is missing, so an upgrade does not flash the system theme first', () => {
    stubSystem(false);
    window.localStorage.setItem('theme', 'dark');
    runScript();
    expect(root()).toHaveClass('dark');
    expect(root()).toHaveAttribute('data-theme', 'dark');
  });

  it('never overrides lg-theme, including an explicit system choice', () => {
    stubSystem(true);
    window.localStorage.setItem('lg-theme', 'system');
    window.localStorage.setItem('theme', 'light');
    runScript();
    expect(root()).toHaveClass('dark');
    expect(root()).not.toHaveAttribute('data-theme');
    root().className = '';
    stubSystem(false);
    window.localStorage.setItem('lg-theme', 'system');
    window.localStorage.setItem('theme', 'dark');
    runScript();
    expect(root()).not.toHaveClass('dark');
    expect(root()).not.toHaveAttribute('data-theme');
  });

  it('ignores a legacy value that is not a theme', () => {
    stubSystem(false);
    window.localStorage.setItem('theme', 'purple');
    runScript();
    expect(root()).toHaveAttribute('data-theme', 'light');
  });
});
