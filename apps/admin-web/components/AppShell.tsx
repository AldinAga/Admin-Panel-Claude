'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import BackToTop from '@/components/BackToTop';
import CommandPalette from '@/components/CommandPalette';
import DashboardHeader from '@/components/DashboardHeader';
import { NavDrawerProvider } from '@/components/NavDrawerContext';
import PermittedSidebar from '@/components/PermittedSidebar';
import QuickActionsDock from '@/components/QuickActionsDock';
import SiteFooter from '@/components/SiteFooter';
import { usePrefs } from '@/hooks/usePrefs';

/** The width below which globals.css turns the sidebar into an off-canvas drawer; keep the two in step. */
const PHONE_QUERY = '(max-width: 900px)';

/**
 * Everything around a dashboard page: backdrop, sidebar (a drawer on phones), top bar, content, quick-action dock.
 * A client component because the drawer state is shared between the top bar's menu button and the sidebar.
 */
export default function AppShell({ children }: { children: ReactNode }) {
  const [navOpen, setNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const pathname = usePathname();
  const dock = usePrefs().dock === 'on';

  // Following a link (any route change) puts the drawer away; otherwise it would stay over the new page.
  useEffect(() => {
    setNavOpen(false);
  }, [pathname]);

  // Opening moves focus into the drawer (its first link), so a keyboard user is not left on a menu button that is
  // now behind the scrim.
  useEffect(() => {
    if (navOpen) document.querySelector<HTMLElement>('#app-sidebar nav a')?.focus();
  }, [navOpen]);

  // The sidebar is only a drawer at phone width; there, while it is open, the page behind it is made inert.
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(PHONE_QUERY);
    const sync = () => setPhone(query.matches);
    sync();
    query.addEventListener?.('change', sync);
    return () => query.removeEventListener?.('change', sync);
  }, []);

  // Dismissing without navigating (Escape, scrim) hands focus back to the button that opened the drawer. The menu
  // button sits inside the part that is inert while the drawer is open, so focus can only move once it has re-rendered.
  const returnFocus = useRef(false);
  useEffect(() => {
    if (navOpen || !returnFocus.current) return;
    returnFocus.current = false;
    document.getElementById('app-menu-button')?.focus();
  }, [navOpen]);
  function dismiss() {
    returnFocus.current = true;
    setNavOpen(false);
  }

  // Escape closes the drawer. Only listening while it is open keeps the key free for everything else.
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss();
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
      <div className={navOpen ? 'shell nav-open' : 'shell'}>
        {/* Sticky top app bar: brand, search, account, then the pill navigation (the phone drawer). The scrim
            lives inside it so it shares the bar's stacking context with the drawer; CSS shows it only at phone width. */}
        <div className="appbar">
          {navOpen && <div className="shell-scrim" aria-hidden="true" onClick={dismiss} />}
          <DashboardHeader onOpenSearch={() => setPaletteOpen(true)} inert={navOpen && phone} />
          <PermittedSidebar />
        </div>
        <div className="shell-main" inert={navOpen && phone}>
          <main className="shell-content" id="main-content">
            <div className="page-enter">{children}</div>
          </main>
          <SiteFooter />
        </div>
      </div>
      {dock && <QuickActionsDock inert={navOpen && phone} />}
      <BackToTop inert={navOpen && phone} />
      {paletteOpen && <CommandPalette onClose={() => setPaletteOpen(false)} />}
    </NavDrawerProvider>
  );
}
