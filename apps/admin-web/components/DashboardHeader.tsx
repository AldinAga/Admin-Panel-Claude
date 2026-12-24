'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { LogOut, Menu, Search } from 'lucide-react';
import { z } from 'zod';
import { navigationItems } from '@/components/DashboardSidebar';
import { useNavDrawer } from '@/components/NavDrawerContext';
import { useMe } from '@/hooks/useMe';
import { usePrefs } from '@/hooks/usePrefs';
import { navVisible } from '@/lib/permissions';
import { apiRequest } from '@/lib/api';
import { roleLabel } from '@/lib/role-labels';

// What the top bar says for each section. Static descriptions only: the prototype's "ažurirano pre 5 s" style
// subtitles would need data this component does not have, and an invented figure is worse than none.
const SECTIONS: { prefix: string; title: string; subtitle: string }[] = [
  { prefix: '/dashboard', title: 'Kontrolna tabla', subtitle: 'Pregled svih proizvoda' },
  { prefix: '/clients', title: 'Klijenti', subtitle: 'Lokali i firme koje koriste vaše proizvode' },
  { prefix: '/subscriptions', title: 'Pretplata', subtitle: 'Plan, rokovi i instalacije' },
  { prefix: '/installations', title: 'Instalacija', subtitle: 'Stanje i licenca jedne instalacije' },
  { prefix: '/fleet', title: 'Flota', subtitle: 'Zdravlje i verzije svih instalacija' },
  { prefix: '/releases', title: 'Izdanja', subtitle: 'Verzije i ciljne verzije po instalaciji ili kanalu' },
  { prefix: '/mcp-keys', title: 'MCP ključevi', subtitle: 'Ključevi za alate koji rade u vaše ime' },
  { prefix: '/crash-reports', title: 'Prijave rušenja', subtitle: 'Greške koje su instalacije poslale' },
  { prefix: '/products', title: 'Proizvodi', subtitle: 'Katalog, planovi i servisni tokeni' },
  { prefix: '/keys', title: 'Ključevi', subtitle: 'Potpisivanje licenci' },
  { prefix: '/operators', title: 'Operateri', subtitle: 'Ko sme da upravlja panelom' },
  { prefix: '/outbox', title: 'Red događaja', subtitle: 'Isporuka poruka proizvodima' },
  { prefix: '/audit', title: 'Audit', subtitle: 'Evidencija svih izmena' },
  { prefix: '/settings', title: 'Podešavanja', subtitle: 'Izgled i ponašanje na ovom uređaju' },
];

// The sections opened most, as tabs in the bar; the side rail still has all of them.
const TABS: Record<string, string> = { '/dashboard': 'Pregled', '/clients': 'Klijenti', '/invoices': 'Fakture', '/installations': 'Instalacije', '/fleet': 'Flota' };

function sectionFor(pathname: string | null) {
  const path = pathname ?? '';
  if (path === '/installations') return { title: 'Instalacije', subtitle: 'Sve instalacije i stanje njihovih licenci' };
  return SECTIONS.find((s) => path === s.prefix || path.startsWith(s.prefix + '/')) ?? { title: 'Centralni admin', subtitle: '' };
}

function initials(name: string): string {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase());
  return letters.join('') || '?';
}

/**
 * @param onOpenSearch Opens the command palette (AppShell owns it, and Ctrl K opens it from anywhere). Optional only so
 *   the bar can be rendered alone in tests; without it the pill has nothing to open.
 */
export default function DashboardHeader({ onOpenSearch, inert = false }: { onOpenSearch?: () => void; inert?: boolean }) {
  const { data: me } = useMe();
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const drawer = useNavDrawer();
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState(false);
  const section = sectionFor(pathname);
  const { hiddenNav } = usePrefs();
  const tabs = navigationItems.filter((i) => TABS[i.href] && navVisible(me, i) && !hiddenNav.includes(i.href));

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
    <header className="topbar" inert={inert}>
      <button
        type="button"
        className="menu-btn spring-press"
        id="app-menu-button"
        aria-label="Meni"
        aria-controls="app-sidebar"
        aria-expanded={drawer.open}
        onClick={() => drawer.setOpen(!drawer.open)}
      >
        <Menu className="h-[18px] w-[18px]" aria-hidden="true" />
      </button>

      <Link href="/dashboard" className="brand" aria-label="Centralni admin">
        <span className="brand-mark" aria-hidden="true" />
        <span className="brand-name">Centralni admin</span>
      </Link>

      <div className="topbar-title">
        {/* Not a heading: every page already has its own h1, and two would split the outline. */}
        <p className="topbar-title-text" data-testid="topbar-title">
          {section.title}
        </p>
        {section.subtitle && <p className="topbar-sub">{section.subtitle}</p>}
      </div>

      <nav className="top-tabs" aria-label="Prečice">
        {tabs.map((t) => {
          const active = pathname === t.href || pathname?.startsWith(t.href + '/');
          return (
            <Link key={t.href} href={t.href} className="top-tab" aria-current={active ? 'page' : undefined}>
              {TABS[t.href]}
            </Link>
          );
        })}
      </nav>

      <div className="topbar-actions">
        <button
          type="button"
          id="app-search-button"
          className="search-pill"
          aria-label="Pretraga klijenata, instalacija"
          aria-haspopup="dialog"
          aria-keyshortcuts="Control+K Meta+K"
          onClick={onOpenSearch}
        >
          <Search className="h-4 w-4 flex-none" aria-hidden="true" />
          <span>Pretraga klijenata, instalacija…</span>
          <span className="kbd" aria-hidden="true">
            Ctrl K
          </span>
        </button>

        <div className="bar-end">
          {me && (
            <div className="flex items-center gap-2.5">
              <div className="hidden text-right leading-tight xl:block">
                <p className="text-sm font-medium">{me.name}</p>
                <p className="text-soft text-xs">{me.roles.map(roleLabel).join(', ')}</p>
              </div>
              <div className="avatar" aria-hidden="true" title={me.name}>
                {initials(me.name)}
              </div>
            </div>
          )}

          {logoutError && (
            <p role="alert" className="text-error text-xs">
              Odjava nije uspela. Pokušajte ponovo.
            </p>
          )}
          <button type="button" onClick={logout} disabled={loggingOut} className="icon-btn spring-press">
            <LogOut className="h-4 w-4" aria-hidden="true" />
            {/* Icon-only on narrow screens; the name stays in the accessibility tree. */}
            <span className="sr-only sm:not-sr-only">Odjavi se</span>
          </button>
        </div>
      </div>
    </header>
  );
}
