import { renderToString } from 'react-dom/server';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@/components/ThemeProvider';
import { ThemeModeSwitch } from '@/components/ThemeModeSwitch';

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.className = '';
  document.documentElement.removeAttribute('data-theme');
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

describe('ThemeModeSwitch', () => {
  it('is a radiogroup of three Serbian-labelled icon buttons, light selected by default', () => {
    render(
      <ThemeProvider>
        <ThemeModeSwitch />
      </ThemeProvider>
    );
    expect(screen.getByRole('radiogroup', { name: 'Tema' })).toBeInTheDocument();
    const system = screen.getByRole('radio', { name: 'Prati sistem' });
    expect(system).toHaveAttribute('aria-checked', 'false');
    expect(system).toHaveAttribute('title', 'Prati sistem');
    expect(screen.getByRole('radio', { name: 'Svetla tema' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Tamna tema' })).toHaveAttribute('aria-checked', 'false');
  });

  it('picking a mode applies it', async () => {
    render(
      <ThemeProvider>
        <ThemeModeSwitch />
      </ThemeProvider>
    );
    await userEvent.click(screen.getByRole('radio', { name: 'Tamna tema' }));
    expect(screen.getByRole('radio', { name: 'Tamna tema' })).toHaveAttribute('aria-checked', 'true');
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    expect(window.localStorage.getItem('lg-theme')).toBe('dark');
  });

  // The provider reads the stored mode after mount, so the pill first sits at 'system' and then jumps to the stored
  // mode. That jump must not be animated, or every page load shows the pill sliding across.
  it('does not animate the pill from system to the stored mode on first load, only on later picks', async () => {
    window.localStorage.setItem('lg-theme', 'dark');
    render(
      <ThemeProvider>
        <ThemeModeSwitch />
      </ThemeProvider>
    );
    const pill = document.querySelector('.seg-pill') as HTMLElement;
    expect(pill.style.transform).toBe('translateX(200%)');
    // Settled: animation is enabled for the next, user-driven, change.
    await waitFor(() => expect(pill.style.transition).toBe(''));
    await userEvent.click(screen.getByRole('radio', { name: 'Svetla tema' }));
    expect(pill.style.transform).toBe('translateX(100%)');
    await userEvent.click(screen.getByRole('radio', { name: 'Prati sistem' }));
    expect(pill.style.transform).toBe('translateX(0%)');
    expect(pill.style.transition).toBe('');
  });

  it('renders the pill without a transition in the server/first-client markup', () => {
    const html = renderToString(
      <ThemeProvider>
        <ThemeModeSwitch />
      </ThemeProvider>
    );
    expect(html).toContain('transition:none');
  });
});
