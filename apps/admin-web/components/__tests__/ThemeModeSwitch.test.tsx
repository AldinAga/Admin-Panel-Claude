import { render, screen } from '@testing-library/react';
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
  it('is a radiogroup of three Serbian-labelled icon buttons, system selected by default', () => {
    render(
      <ThemeProvider>
        <ThemeModeSwitch />
      </ThemeProvider>
    );
    expect(screen.getByRole('radiogroup', { name: 'Tema' })).toBeInTheDocument();
    const system = screen.getByRole('radio', { name: 'Prati sistem' });
    expect(system).toHaveAttribute('aria-checked', 'true');
    expect(system).toHaveAttribute('title', 'Prati sistem');
    expect(screen.getByRole('radio', { name: 'Svetla tema' })).toHaveAttribute('aria-checked', 'false');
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
});
