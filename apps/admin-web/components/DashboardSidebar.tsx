'use client';

import { Fragment } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Activity, Bug, FileUp, FlaskConical, KeyRound, LayoutDashboard, Package, Receipt, Rocket, ScrollText, Send, Server, Settings, ShieldCheck, Users, Wallet, type LucideIcon } from 'lucide-react';
import { useNavDrawer } from '@/components/NavDrawerContext';
import { cn } from '@/lib/utils';

export interface NavItem {
  label: string;
  href: string;
  icon: LucideIcon;
  /** Permission the operator needs to see this item; absent means every signed-in operator. */
  permission?: string;
  /** Heading this item sits under in the side column; consecutive items with the same one share it. */
  group?: string;
  /** Role key the operator must hold (a feature only the owner role may use); checked by `navVisible`. */
  role?: string;
}

// Exported as plain data: PermittedSidebar filters it by the operator's
// permissions before handing it to the sidebar; this component never decides
// who may see what.
export const navigationItems: NavItem[] = [
  { label: 'Kontrolna tabla', href: '/dashboard', icon: LayoutDashboard },
  { label: 'Klijenti', href: '/clients', group: 'Poslovanje', icon: Users },
  { label: 'Fakture', href: '/invoices', group: 'Poslovanje', icon: Receipt, permission: 'client.read' },
  { label: 'Uplate', href: '/payments', group: 'Poslovanje', icon: Wallet, permission: 'client.read' },
  { label: 'Uvoz izvoda', href: '/bank-imports', group: 'Poslovanje', icon: FileUp, permission: 'invoice.write' },
  { label: 'Proizvodi', href: '/products', group: 'Poslovanje', icon: Package },
  { label: 'Instalacije', href: '/installations', group: 'Instalacije', icon: Server, permission: 'installation.read' },
  { label: 'Flota', href: '/fleet', group: 'Instalacije', icon: Activity, permission: 'installation.read' },
  { label: 'Izdanja', href: '/releases', group: 'Instalacije', icon: Rocket, permission: 'product.read' },
  { label: 'Prijave rušenja', href: '/crash-reports', group: 'Instalacije', icon: Bug, permission: 'installation.read' },
  { label: 'Ključevi', href: '/keys', group: 'Sistem', icon: KeyRound, permission: 'key.rotate' },
  { label: 'Operateri', href: '/operators', group: 'Sistem', icon: ShieldCheck, permission: 'operator.manage' },
  { label: 'Red događaja', href: '/outbox', group: 'Sistem', icon: Send, permission: 'outbox.manage' },
  { label: 'Demo restorani', href: '/demo-restorani', group: 'Sistem', icon: FlaskConical, role: 'owner' },
  { label: 'Audit', href: '/audit', group: 'Sistem', icon: ScrollText },
  { label: 'Podešavanja', href: '/settings', group: 'Sistem', icon: Settings },
];

export default function DashboardSidebar({ items = navigationItems }: { items?: NavItem[] }) {
  const pathname = usePathname();
  const drawer = useNavDrawer();

  return (
    // From 900 px up it is the side column, below that the drawer (see .shell-side in globals.css).
    <aside id="app-sidebar" className="shell-side" aria-label="Bočni meni">
      <nav aria-label="Glavna navigacija">
        <ul className="space-y-1">
          {items.map((item, i) => {
            const isActive = pathname === item.href || pathname.startsWith(item.href + '/');
            const Icon = item.icon;
            return (
              <Fragment key={item.href}>
                {item.group && item.group !== items[i - 1]?.group && (
                  <li className="nav-group" role="presentation">
                    {item.group}
                  </li>
                )}
              <li>
                <Link
                  href={item.href}
                  onClick={() => drawer.setOpen(false)}
                  className={cn('nav-link', isActive && 'nav-link-active')}
                  aria-current={isActive ? 'page' : undefined}
                  title={item.label}
                >
                  <Icon className="h-[18px] w-[18px] flex-shrink-0" strokeWidth={2} aria-hidden="true" />
                  <span>{item.label}</span>
                </Link>
              </li>
              </Fragment>
            );
          })}
        </ul>
      </nav>
      <p className="side-foot">
        <span>Autor: </span>
        <a href="https://ald1n.com" rel="noopener">Ald1n</a>
      </p>
    </aside>
  );
}
