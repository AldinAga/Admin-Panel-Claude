'use client';

import { Moon, Sun } from 'lucide-react';
import { useTheme } from '@/components/ThemeProvider';

export default function DashboardHeader() {
  const { theme, toggleTheme } = useTheme();

  return (
    <header className="glass-panel fixed left-0 right-0 top-0 z-30 flex h-16 items-center justify-end border-b px-4 pl-20 lg:pl-72">
      <div className="flex items-center gap-3">
        {/* Operator name, roles and the "Odjavi se" action are added here once the session exists. */}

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
