import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';

// The header also hosts the operator area; theme switching does not need a session, so stub it.
vi.mock('@/hooks/useMe', () => ({ useMe: () => ({ data: undefined }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ clear: () => {} }) }));
import { ThemeProvider } from '@/components/ThemeProvider';
import DashboardHeader from '@/components/DashboardHeader';

function stubSystemTheme(dark: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: dark && query.includes('dark'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

describe('theme switching', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.className = '';
    stubSystemTheme(false);
  });

  it('toggles the dark class on <html> and remembers the choice', async () => {
    render(
      <ThemeProvider>
        <DashboardHeader />
      </ThemeProvider>
    );
    expect(document.documentElement).not.toHaveClass('dark');

    await userEvent.click(screen.getByRole('button', { name: 'Tamni način rada' }));
    expect(document.documentElement).toHaveClass('dark');
    expect(window.localStorage.getItem('theme')).toBe('dark');

    await userEvent.click(screen.getByRole('button', { name: 'Svetli način rada' }));
    expect(document.documentElement).not.toHaveClass('dark');
    expect(document.documentElement).toHaveClass('light');
    expect(window.localStorage.getItem('theme')).toBe('light');
  });

  it('starts dark when the OS prefers dark and nothing is stored', () => {
    stubSystemTheme(true);
    render(
      <ThemeProvider>
        <DashboardHeader />
      </ThemeProvider>
    );
    expect(document.documentElement).toHaveClass('dark');
  });
});
