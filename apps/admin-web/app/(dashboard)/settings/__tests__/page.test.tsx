import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '@/app/(dashboard)/settings/page';
import { getPrefs, setPrefs } from '@/lib/prefs';

const me = { id: 'u1', email: 'a@primer.rs', name: 'Proba', roles: ['owner'], permissions: ['client.read'], expiresAt: '2030-01-01T00:00:00.000Z' };

afterEach(() => {
  setPrefs('reset');
  vi.unstubAllGlobals();
});

function open() {
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify(me), { status: 200 })));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SettingsPage />
    </QueryClientProvider>
  );
}

describe('settings page', () => {
  it('remembers a choice, hides a menu item and goes back to the defaults', async () => {
    open();
    fireEvent.click(screen.getByRole('radio', { name: 'Sa nazivima' }));
    expect(getPrefs().menu).toBe('wide');

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Fakture' }));
    expect(getPrefs().hiddenNav).toEqual(['/invoices']);
    // Neither of these can be hidden, and there is no theme choice: the device decides.
    expect(screen.queryByRole('checkbox', { name: 'Kontrolna tabla' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Podešavanja' })).toBeNull();
    expect(screen.queryByRole('radio', { name: /tamna/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Vrati na početno' }));
    expect(getPrefs().menu).toBe('narrow');
    expect(getPrefs().hiddenNav).toEqual([]);
  });
});
