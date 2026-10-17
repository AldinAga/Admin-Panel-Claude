'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import CommandPalette from '@/components/CommandPalette';
import DashboardHeader from '@/components/DashboardHeader';
import { GlassBackdrop } from '@/components/glass/GlassBackdrop';
import { NavDrawerProvider } from '@/components/NavDrawerContext';
import PermittedSidebar from '@/components/PermittedSidebar';
import QuickActionsDock from '@/components/QuickActionsDock';

/**
 * Everything around a dashboard page: backdrop, sidebar (a drawer on phones), top bar, content, quick-action dock.
 * A client component because the drawer state is shared between the top bar's menu button and the sidebar.
 */
export default function AppShell({ children }: { children: ReactNode }) {
  const [navOpen, setNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const pathname = usePathname();

  // Following a link (any route change) puts the drawer away; otherwise it would stay over the new page.
  useEffect(() => {
    setNavOpen(false);
  }, [pathname]);

  // Opening moves focus into the drawer (its first link), so a keyboard user is not left on a menu button that is
  // now behind the scrim.
  useEffect(() => {
    if (navOpen) document.querySelector<HTMLElement>('#app-sidebar nav a')?.focus();
  }, [navOpen]);

  // Dismissing without navigating (Escape, scrim) hands focus back to the button that opened the drawer.
  function dismiss() {
    setNavOpen(false);
    document.getElementById('app-menu-button')?.focus();
  }

  // Escape closes the drawer. Only listening while it is open keeps the key free for everything else.
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNavOpen(false);
        document.getElementById('app-menu-button')?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [navOpen]);

  // Ctrl K / Cmd K toggles the command palette from anywhere, text fields included (a plain letter never does).
  // preventDefault also keeps the browser's own Ctrl K (focus the address bar's search) from running.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 'k') return;
      e.preventDefault();
      // Another dialog (a TOTP confirmation, a one-time secret) holds input the palette would bury, and a result
      // chosen from it would navigate away from that dialog.
      if (!paletteOpen && document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      setPaletteOpen(!paletteOpen);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [paletteOpen]);

  return (
    <NavDrawerProvider value={{ open: navOpen, setOpen: setNavOpen }}>
      <GlassBackdrop />
      <div className={navOpen ? 'shell nav-open' : 'shell'}>
        {/* The scrim exists only while the drawer is open, and CSS shows it only at phone width. */}
        {navOpen && <div className="shell-scrim" aria-hidden="true" onClick={dismiss} />}
        <PermittedSidebar />
        <div className="shell-main">
          <DashboardHeader onOpenSearch={() => setPaletteOpen(true)} />
          <main className="shell-content">
            <div className="page-enter">{children}</div>
          </main>
        </div>
      </div>
      <QuickActionsDock />
      {paletteOpen && <CommandPalette onClose={() => setPaletteOpen(false)} />}
    </NavDrawerProvider>
  );
}
