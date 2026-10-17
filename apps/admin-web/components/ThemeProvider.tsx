'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  DARK_QUERY,
  applyTheme,
  getStoredMode,
  persistMode,
  type ResolvedTheme,
  type ThemeMode,
} from '@/lib/theme';

interface ThemeContextType {
  mode: ThemeMode;
  /** What is actually on screen: `system` already resolved to light or dark. */
  resolved: ResolvedTheme;
  setMode: (mode: ThemeMode) => void;
  /** False until the stored mode has been read after mount; lets UI skip animating that first correction. */
  ready: boolean;
  /** Kept for the legacy header toggle; same as `resolved`. */
  theme: ResolvedTheme;
  /** Flips the resolved theme into an explicit choice. */
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

export function ThemeProvider({ children }: { children: ReactNode }) {
  // Server and first client render agree on 'system'/'light'; the real choice is
  // read after mount (theme-script.tsx has already put the right class on
  // <html> before paint, so there is no visible flash).
  const [mode, setModeState] = useState<ThemeMode>('system');
  const [resolved, setResolved] = useState<ResolvedTheme>('light');
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const stored = getStoredMode();
    setModeState(stored);
    setResolved(applyTheme(stored));
    setReady(true);
  }, []);

  // Follow the OS live, but only while the user has not overridden it. The
  // listener is detached (not just ignored) for explicit modes, so a stale
  // handler can never repaint over a chosen theme.
  useEffect(() => {
    if (mode !== 'system' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(DARK_QUERY);
    const onChange = () => setResolved(applyTheme('system'));
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [mode]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    setResolved(applyTheme(next));
    persistMode(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setMode(document.documentElement.classList.contains('dark') ? 'light' : 'dark');
  }, [setMode]);

  return (
    <ThemeContext.Provider value={{ mode, resolved, setMode, ready, theme: resolved, toggleTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useThemeMode() {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('useThemeMode must be used within a ThemeProvider');
  return context;
}

/** Legacy alias for callers that only need the resolved theme and a toggle. */
export const useTheme = useThemeMode;
