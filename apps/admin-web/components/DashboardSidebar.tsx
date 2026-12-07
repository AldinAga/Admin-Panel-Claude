'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Activity, Bug, FileUp, KeyRound, LayoutDashboard, Package, Receipt, Rocket, ScrollText, Send, ShieldCheck, Users, Wallet, type LucideIcon } from 'lucide-react';
import { GlassCard } from '@/components/glass/GlassCard';
import { useNavDrawer } from '@/components/NavDrawerContext';
import { cn } from '@/lib/utils';

export interface NavItem {
  label: string;
  href: string;
  icon: LucideIcon;
  /** Permission the operator needs to see this item; absent means every signed-in operator. */
  permission?: string;
}

// Exported as plain data: PermittedSidebar filters it by the operator's
// permissions before handing it to the sidebar; this component never decides
// who may see what.
export const navigationItems: NavItem[] = [
  { label: 'Kontrolna tabla', href: '/dashboard', icon: LayoutDashboard },
  { label: 'Klijenti', href: '/clients', icon: Users },
  { label: 'Fakture', href: '/invoices', icon: Receipt, permission: 'client.read' },
  { label: 'Uplate', href: '/payments', icon: Wallet, permission: 'client.read' },
  { label: 'Uvoz izvoda', href: '/bank-imports', icon: FileUp, permission: 'invoice.write' },
  { label: 'Proizvodi', href: '/products', icon: Package },
  { label: 'Flota', href: '/fleet', icon: Activity, permission: 'installation.read' },
  { label: 'Izdanja', href: '/releases', icon: Rocket, permission: 'product.read' },
  { label: 'Prijave rušenja', href: '/crash-reports', icon: Bug, permission: 'installation.read' },
  { label: 'Ključevi', href: '/keys', icon: KeyRound, permission: 'key.rotate' },
  { label: 'Operateri', href: '/operators', icon: ShieldCheck, permission: 'operator.manage' },
  { label: 'Red događaja', href: '/outbox', icon: Send, permission: 'outbox.manage' },
  { label: 'Audit', href: '/audit', icon: ScrollText },
];

export default function DashboardSidebar({ items = navigationItems }: { items?: NavItem[] }) {
  const pathname = usePathname();
  const drawer = useNavDrawer();

  return (
    // A glass card; above 900 px it is the static left column, below it the drawer (see .shell-side in globals.css).
    <GlassCard as="aside" id="app-sidebar" className="shell-side" aria-label="Bočni meni">
      <Link href="/dashboard" className="brand" aria-label="Centralni admin">
        <span className="brand-logo" aria-hidden="true" />
        <span>Centralni admin</span>
      </Link>

      <nav aria-label="Glavna navigacija">
        <ul className="space-y-1">
          {items.map((item) => {
            const isActive = pathname === item.href || pathname.startsWith(item.href + '/');
            const Icon = item.icon;
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  onClick={() => drawer.setOpen(false)}
                  className={cn('nav-link', isActive && 'nav-link-active')}
                  aria-current={isActive ? 'page' : undefined}
                >
                  <Icon className="h-[18px] w-[18px] flex-shrink-0" strokeWidth={2} aria-hidden="true" />
                  <span>{item.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </GlassCard>
  );
}
