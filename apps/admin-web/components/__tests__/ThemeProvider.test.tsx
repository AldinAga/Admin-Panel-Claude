import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';

// The header also hosts the operator area; theme switching does not need a session, so stub it.
vi.mock('@/hooks/useMe', () => ({ useMe: () => ({ data: undefined }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/dashboard' }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ clear: () => {} }) }));
import { ThemeProvider, useThemeMode } from '@/components/ThemeProvider';
import DashboardHeader from '@/components/DashboardHeader';

type Listener = (e: { matches: boolean }) => void;

/**
 * A controllable `prefers-color-scheme` stand-in. `setSystemDark` fires the same
 * `change` event a real OS appearance switch does, so the tests can tell a
 * provider that follows the system apart from one that read it once.
 */
function stubSystemTheme(initialDark: boolean) {
  let dark = initialDark;
  const listeners = new Set<Listener>();
  window.matchMedia = ((query: string) => ({
    get matches() {
      return dark && query.includes('dark');
    },
    media: query,
    addEventListener: (_: string, l: Listener) => listeners.add(l),
    removeEventListener: (_: string, l: Listener) => listeners.delete(l),
  })) as unknown as typeof window.matchMedia;
  return {
    setSystemDark(next: boolean) {
      dark = next;
      listeners.forEach((l) => l({ matches: next }));
    },
    listenerCount: () => listeners.size,
  };
}

function Probe() {
  const { mode, resolved, setMode } = useThemeMode();
  return (
    <div>
      <output data-testid="state">{`${mode}/${resolved}`}</output>
      <button onClick={() => setMode('system')}>sys</button>
      <button onClick={() => setMode('light')}>light</button>
      <button onClick={() => setMode('dark')}>dark</button>
    </div>
  );
}

const root = () => document.documentElement;

describe('theme mode', () => {
  beforeEach(() => {
    window.localStorage.clear();
    root().className = '';
    root().removeAttribute('data-theme');
  });

  it('defaults to light even when the OS prefers dark', () => {
    stubSystemTheme(true);
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    expect(screen.getByTestId('state')).toHaveTextContent('light/light');
    expect(root()).not.toHaveClass('dark');
    expect(root()).toHaveAttribute('data-theme', 'light');
  });

  it('follows the OS only after system is chosen, and remembers that across a reload', async () => {
    stubSystemTheme(true);
    const first = render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    await userEvent.click(screen.getByText('sys'));
    expect(screen.getByTestId('state')).toHaveTextContent('system/dark');
    first.unmount();
    root().className = '';
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    expect(screen.getByTestId('state')).toHaveTextContent('system/dark');
    expect(root()).toHaveClass('dark');
  });

  it('light and dark set data-theme and are remembered under lg-theme; system clears it', async () => {
    stubSystemTheme(false);
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );

    await userEvent.click(screen.getByText('dark'));
    expect(root()).toHaveAttribute('data-theme', 'dark');
    expect(root()).toHaveClass('dark');
    expect(window.localStorage.getItem('lg-theme')).toBe('dark');

    await userEvent.click(screen.getByText('light'));
    expect(root()).toHaveAttribute('data-theme', 'light');
    expect(root()).not.toHaveClass('dark');
    expect(window.localStorage.getItem('lg-theme')).toBe('light');

    await userEvent.click(screen.getByText('sys'));
    expect(root()).not.toHaveAttribute('data-theme');
    expect(window.localStorage.getItem('lg-theme')).toBe('system');
  });

  it('restores a stored explicit choice on mount', () => {
    stubSystemTheme(false);
    window.localStorage.setItem('lg-theme', 'dark');
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    expect(screen.getByTestId('state')).toHaveTextContent('dark/dark');
    expect(root()).toHaveAttribute('data-theme', 'dark');
  });

  it('applies an OS theme change live while the mode is system', () => {
    const os = stubSystemTheme(false);
    window.localStorage.setItem('lg-theme', 'system');
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    expect(root()).not.toHaveClass('dark');

    act(() => os.setSystemDark(true));
    expect(root()).toHaveClass('dark');
    expect(screen.getByTestId('state')).toHaveTextContent('system/dark');
    expect(root()).not.toHaveAttribute('data-theme');
  });

  it('ignores an OS theme change while an explicit mode is chosen', async () => {
    const os = stubSystemTheme(false);
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    await userEvent.click(screen.getByText('light'));
    // The system listener must be detached, not merely ignored by a later check.
    expect(os.listenerCount()).toBe(0);

    act(() => os.setSystemDark(true));
    expect(root()).not.toHaveClass('dark');
    expect(screen.getByTestId('state')).toHaveTextContent('light/light');

    await userEvent.click(screen.getByText('dark'));
    act(() => os.setSystemDark(false));
    expect(root()).toHaveClass('dark');
  });
});

describe('header theme switch', () => {
  beforeEach(() => {
    window.localStorage.clear();
    root().className = '';
    root().removeAttribute('data-theme');
    stubSystemTheme(false);
  });

  it('toggles the dark class on <html> and remembers the choice', async () => {
    render(
      <ThemeProvider>
        <DashboardHeader />
      </ThemeProvider>
    );
    expect(root()).not.toHaveClass('dark');

    await userEvent.click(screen.getByRole('radio', { name: 'Tamna tema' }));
    expect(root()).toHaveClass('dark');
    expect(window.localStorage.getItem('lg-theme')).toBe('dark');

    await userEvent.click(screen.getByRole('radio', { name: 'Svetla tema' }));
    expect(root()).not.toHaveClass('dark');
    expect(window.localStorage.getItem('lg-theme')).toBe('light');
  });

  it('starts light when the OS prefers dark and nothing is stored', () => {
    stubSystemTheme(true);
    render(
      <ThemeProvider>
        <DashboardHeader />
      </ThemeProvider>
    );
    expect(root()).not.toHaveClass('dark');
  });
});
