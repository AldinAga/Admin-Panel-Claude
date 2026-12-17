'use client';

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { HardDrive, Plus, Search, Users, X, type LucideIcon } from 'lucide-react';
import { navigationItems } from '@/components/DashboardSidebar';
import { useMe } from '@/hooks/useMe';
import { api } from '@/lib/api';
import { can } from '@/lib/permissions';
import { clientPageSchema, installationPageSchema, type Client, type InstallationListItem } from '@/lib/schemas';

/** How long the operator must stop typing before a request goes out. */
export const PALETTE_DEBOUNCE_MS = 250;
/** Below this many characters nothing is requested at all (a one-letter search would match half the fleet). */
const MIN_CHARS = 2;
const CLIENT_LIMIT = 5;
const INSTALLATION_LIMIT = 5;
/** Installations are looked up per client found; only the best matches are worth a request each. */
const INSTALLATION_CLIENTS = 3;

interface Entry {
  id: string;
  group: string;
  label: string;
  detail?: string;
  href: string;
  icon: LucideIcon;
}

interface Action {
  label: string;
  detail?: string;
  href: string;
  /** The same permission the destination checks before it offers the flow. */
  permission: string;
}

// Quick actions are links into EXISTING flows, exactly like the floating dock: the palette owns no form or dialog.
// A subscription or installation belongs to a parent that a global shortcut cannot name, so those go to the client
// list, where the operator picks it.
const ACTIONS: Action[] = [
  { label: 'Novi klijent', href: '/clients?new=1', permission: 'client.write' },
  { label: 'Nova pretplata', detail: 'izaberite klijenta', href: '/clients', permission: 'subscription.write' },
  { label: 'Nova instalacija', detail: 'izaberite klijenta i pretplatu', href: '/clients', permission: 'installation.create' },
  { label: 'Nova uplata', href: '/payments?new=1', permission: 'invoice.write' },
];

/** Lower-case and strip diacritics, so "kljuc" finds "Ključevi" and "dorcol" finds "Dorćol". */
function fold(s: string): string {
  return s.toLowerCase().replace(/đ/g, 'dj').normalize('NFD').replace(/\p{M}/gu, '');
}

interface Found {
  clients: Client[];
  installations: InstallationListItem[];
  /** True when some installation lookups failed: what is shown is then incomplete, and the palette says so. */
  installationsFailed: boolean;
}

/**
 * Clients by name through the list endpoint's `q` filter. The installations list has no text filter, so installations
 * are those of the best-matching clients (filtered by `clientId`, which it does support) and carry their client's
 * name: what the palette shows is exactly what the endpoints returned, never a guess. Only a failure of the clients
 * request fails the search; a failed installation lookup leaves the rest and is reported through `installationsFailed`.
 */
async function searchFleet(term: string, withInstallations: boolean): Promise<Found> {
  const clients = await api('GET', `clients?q=${encodeURIComponent(term)}&limit=${CLIENT_LIMIT}`, { schema: clientPageSchema });
  if (!withInstallations) return { clients: clients.items, installations: [], installationsFailed: false };
  // allSettled: the clients are already in hand, so one failed installation lookup must not blank them.
  const settled = await Promise.allSettled(
    clients.items
      .slice(0, INSTALLATION_CLIENTS)
      .map((c) =>
        api('GET', `installations?clientId=${encodeURIComponent(c.id)}&limit=${INSTALLATION_LIMIT}`, { schema: installationPageSchema })
      )
  );
  const pages = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  return {
    clients: clients.items,
    installations: pages.flatMap((p) => p.items).slice(0, INSTALLATION_LIMIT),
    installationsFailed: pages.length < settled.length,
  };
}

/**
 * The Ctrl K palette: a search over clients and installations, plus shortcuts to pages and quick actions. Mounted
 * only while open (AppShell), so every opening starts clean and nothing runs while it is closed.
 *
 * - Dialog and focus: portalled like ModalShell (a `.glass` ancestor would otherwise capture a fixed element), Tab is
 *   kept inside, and focus goes back to what had it when the palette opened. Unlike ModalShell, Escape and a click on
 *   the backdrop close it: it holds no one-time secret and no in-flight request an accidental dismissal could lose.
 * - Combobox pattern: DOM focus stays in the text box; the highlighted option is announced through
 *   `aria-activedescendant` while the options carry `role="option"` and `aria-selected`.
 * - Requests: none under two characters, debounced, one query key per term. TanStack Query only ever hands the
 *   component the data of the key it currently asks for, so a slow answer to an earlier term cannot overwrite a newer
 *   one (it lands in the cache of a key nobody is reading).
 * - Permissions only decide what to show: admin-api answers 403 regardless.
 */
export default function CommandPalette({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const { data: me } = useMe();
  const uid = useId();
  const listboxId = `${uid}-listbox`;
  const optionId = (i: number) => `${uid}-option-${i}`;

  const card = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // What had focus before the palette took it; captured during the first render, before the effect below moves focus.
  const [opener] = useState<Element | null>(() => (typeof document === 'undefined' ? null : document.activeElement));
  const [text, setText] = useState('');
  const [debounced, setDebounced] = useState('');
  const [active, setActive] = useState(0);

  const term = text.trim();
  const canClients = can(me, 'client.read');
  const canInstallations = canClients && can(me, 'installation.read');

  useEffect(() => {
    field.current?.focus();
    return () => {
      // Back to the opener; if it is gone (or was the page body, e.g. Safari does not focus a clicked button), the
      // top bar's search button is where an operator would expect to land.
      const target =
        opener && opener !== document.body && document.contains(opener) ? opener : document.getElementById('app-search-button');
      (target as HTMLElement | null)?.focus();
    };
  }, [opener]);

  useEffect(() => {
    // Falling below the minimum drops the term at once; otherwise wait for a pause in typing.
    if (term.length < MIN_CHARS) {
      setDebounced('');
      return;
    }
    const timer = setTimeout(() => setDebounced(term), PALETTE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [term]);

  const searchable = canClients && term.length >= MIN_CHARS;
  const settled = debounced === term;
  const search = useQuery({
    queryKey: ['palette', 'search', debounced, canInstallations],
    queryFn: () => searchFleet(debounced, canInstallations),
    enabled: searchable && settled && debounced.length >= MIN_CHARS,
    retry: false,
    staleTime: 15_000,
    gcTime: 60_000,
  });
  const searching = searchable && (!settled || search.isFetching);
  const failed = searchable && settled && search.isError && !search.isFetching;
  const found = searchable && settled && !search.isFetching ? search.data : undefined;

  const entries = useMemo<Entry[]>(() => {
    const needle = fold(term);
    const matches = (label: string) => needle === '' || fold(label).includes(needle);
    const list: Entry[] = [];
    for (const c of found?.clients ?? []) {
      list.push({
        id: `client-${c.id}`,
        group: 'Klijenti',
        label: c.name,
        detail: c.status === 'archived' ? 'Arhiviran' : (c.legalName ?? undefined),
        href: `/clients/${encodeURIComponent(c.id)}`,
        icon: Users,
      });
    }
    for (const i of found?.installations ?? []) {
      list.push({
        id: `installation-${i.id}`,
        group: 'Instalacije',
        label: i.name ?? 'Instalacija bez naziva',
        detail: i.clientName,
        href: `/installations/${encodeURIComponent(i.id)}`,
        icon: HardDrive,
      });
    }
    if (me) {
      for (const a of ACTIONS) {
        if (can(me, a.permission) && matches(a.label)) {
          list.push({ id: `action-${a.label}`, group: 'Akcije', label: a.label, detail: a.detail, href: a.href, icon: Plus });
        }
      }
      for (const item of navigationItems) {
        if ((!item.permission || can(me, item.permission)) && matches(item.label)) {
          list.push({ id: `page-${item.href}`, group: 'Stranice', label: item.label, href: item.href, icon: item.icon });
        }
      }
    }
    return list;
  }, [term, found, me]);

  // A new result set starts at its first entry.
  const signature = entries.map((e) => e.id).join('|');
  useEffect(() => setActive(0), [signature]);
  const current = entries.length === 0 ? -1 : Math.min(active, entries.length - 1);

  useEffect(() => {
    if (current >= 0) document.getElementById(optionId(current))?.scrollIntoView?.({ block: 'nearest' });
    // optionId is derived from uid, which never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  function go(entry: Entry) {
    onClose();
    router.push(entry.href);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'Tab') {
      // Two stops (the box and the close button) are enough to need a trap: leaving would put focus behind the scrim.
      const stops = Array.from(card.current?.querySelectorAll<HTMLElement>('input, button:not(:disabled)') ?? []);
      if (stops.length === 0) return;
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : at === -1 || at === stops.length - 1 ? 0 : at + 1;
      e.preventDefault();
      stops[next]!.focus();
      return;
    }
    if (e.target !== field.current || entries.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((current + step + entries.length) % entries.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // While a search is pending the list on screen is about to change (and its first row is a shortcut that only
      // happens to match the first letters). Opening it now would be opening something the operator never chose.
      if (searching) return;
      if (current >= 0) go(entries[current]!);
    }
  }

  if (typeof document === 'undefined') return null;

  // Not "nothing" while `me` is still loading: the shortcuts are simply not known yet, and saying there are none
  // would be untrue.
  const installationsMissing = !!found?.installationsFailed;
  const nothing = !!me && entries.length === 0 && !searching && !failed;
  const groups: { name: string; items: { entry: Entry; index: number }[] }[] = [];
  entries.forEach((entry, index) => {
    let g = groups[groups.length - 1];
    if (!g || g.name !== entry.group) {
      g = { name: entry.group, items: [] };
      groups.push(g);
    }
    g.items.push({ entry, index });
  });

  return createPortal(
    <div
      data-testid="palette-backdrop"
      className="modal-backdrop palette-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-label="Komandna paleta"
        tabIndex={-1}
        className="glass modal-card palette-card outline-none"
        onKeyDown={onKeyDown}
      >
        <div className="palette-head">
          <Search className="h-4 w-4 flex-none" aria-hidden="true" />
          <input
            ref={field}
            type="text"
            role="combobox"
            className="palette-input"
            aria-label="Pretraga klijenata, instalacija i stranica"
            aria-autocomplete="list"
            aria-expanded={entries.length > 0}
            aria-controls={listboxId}
            aria-activedescendant={current >= 0 ? optionId(current) : undefined}
            placeholder="Pretražite klijente, instalacije, stranice…"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            maxLength={100}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="button" className="palette-close spring-press" aria-label="Zatvori" onClick={onClose}>
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="palette-list" id={listboxId} role="listbox" aria-label="Rezultati">
          {groups.map((g) => (
            <div key={g.name} role="group" aria-label={g.name} className="palette-group">
              <p className="palette-group-title" aria-hidden="true">
                {g.name}
              </p>
              {g.items.map(({ entry, index }) => {
                const Icon = entry.icon;
                return (
                  <div
                    key={entry.id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === current}
                    data-href={entry.href}
                    className="palette-option"
                    // Keep DOM focus in the text box: a click on an option must not blur it before the click lands.
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => index !== current && setActive(index)}
                    onClick={() => go(entry)}
                  >
                    <Icon className="h-4 w-4 flex-none" aria-hidden="true" />
                    <span className="palette-option-label">{entry.label}</span>
                    {entry.detail && <span className="palette-option-detail">{entry.detail}</span>}
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        {/* One polite status line: searching, nothing found, or that the installations part of the answer is missing. */}
        <p role="status" className="palette-status">
          {searching ? 'Pretraga…' : nothing ? 'Nema rezultata' : installationsMissing ? 'Instalacije trenutno nisu dostupne' : ''}
        </p>
        {failed && (
          <p role="alert" className="palette-error">
            Pretraga nije uspela. Pokušajte ponovo.
          </p>
        )}
        <p className="palette-hint" aria-hidden="true">
          <span className="kbd">↑↓</span> izbor <span className="kbd">Enter</span> otvara <span className="kbd">Esc</span> zatvara
        </p>
      </div>
    </div>,
    document.body
  );
}
