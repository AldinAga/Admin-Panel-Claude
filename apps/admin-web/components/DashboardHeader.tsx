'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { LogOut, Moon, Sun } from 'lucide-react';
import { z } from 'zod';
import { useTheme } from '@/components/ThemeProvider';
import { useMe } from '@/hooks/useMe';
import { apiRequest } from '@/lib/api';
import { roleLabel } from '@/lib/role-labels';

export default function DashboardHeader() {
  const { theme, toggleTheme } = useTheme();
  const { data: me } = useMe();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState(false);

  async function logout() {
    if (loggingOut) return;
    setLoggingOut(true);
    setLogoutError(false);
    try {
      await apiRequest('POST', '/api/auth/logout', { schema: z.unknown() });
    } catch {
      // The cookie is still valid, so pretending to be signed out would be a lie.
      setLogoutError(true);
      setLoggingOut(false);
      return;
    }
    // Drop everything cached for this operator before the next one can sign in on this browser.
    queryClient.clear();
    router.push('/login');
  }

  return (
    <header className="glass-panel fixed left-0 right-0 top-0 z-30 flex h-16 items-center justify-end border-b px-4 pl-20 lg:pl-72">
      <div className="flex items-center gap-3">
        {me && (
          <div className="text-right leading-tight">
            <p className="text-sm font-medium">{me.name}</p>
            <p className="text-xs text-gray-600 dark:text-gray-400">{me.roles.map(roleLabel).join(', ')}</p>
          </div>
        )}
        {logoutError && (
          <p role="alert" className="text-xs text-red-600">
            Odjava nije uspela. Pokušajte ponovo.
          </p>
        )}
        <button
          type="button"
          onClick={logout}
          disabled={loggingOut}
          className="flex items-center gap-1.5 rounded-lg px-2 py-2 text-sm transition-colors hover:bg-white/60 disabled:opacity-60 dark:hover:bg-white/10"
        >
          <LogOut className="h-4 w-4" aria-hidden="true" />
          Odjavi se
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          className="rounded-lg p-2 transition-colors hover:bg-white/60 dark:hover:bg-white/10"
          aria-label={theme === 'dark' ? 'Svetli način rada' : 'Tamni način rada'}
        >
          {theme === 'dark' ? (
            <Sun className="h-5 w-5 text-yellow-400" />
          ) : (
            <Moon className="h-5 w-5 text-gray-600 dark:text-gray-300" />
          )}
        </button>
      </div>
    </header>
  );
}
