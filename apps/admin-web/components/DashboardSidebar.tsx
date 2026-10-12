'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  KeyRound,
  LayoutDashboard,
  Package,
  ScrollText,
  Send,
  ShieldCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';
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
  { label: 'Proizvodi', href: '/products', icon: Package },
  { label: 'Ključevi', href: '/keys', icon: KeyRound, permission: 'key.rotate' },
  { label: 'Operateri', href: '/operators', icon: ShieldCheck, permission: 'operator.manage' },
  { label: 'Red događaja', href: '/outbox', icon: Send, permission: 'outbox.manage' },
  { label: 'Audit', href: '/audit', icon: ScrollText },
];

export default function DashboardSidebar({ items = navigationItems }: { items?: NavItem[] }) {
  const pathname = usePathname();

  return (
    // Icon rail below the lg breakpoint, full width with labels above it.
    <aside
      className="glass-panel fixed left-0 top-0 z-40 h-full w-16 border-r lg:w-64"
      aria-label="Bočni meni"
    >
      <div className="flex h-full flex-col">
        <div className="flex h-16 items-center border-b border-white/60 px-4 dark:border-white/10">
          <Link href="/dashboard" className="flex items-center gap-2.5" aria-label="Centralni admin">
            <span className="icon-chip h-9 w-9 shrink-0">
              <ShieldCheck className="h-5 w-5" strokeWidth={2.25} />
            </span>
            <span className="admin-heading hidden text-lg font-bold lg:inline">Centralni admin</span>
          </Link>
        </div>

        <nav className="flex-1 overflow-y-auto px-2 py-4" aria-label="Glavna navigacija">
          <ul className="space-y-1">
            {items.map((item) => {
              const isActive = pathname === item.href || pathname.startsWith(item.href + '/');
              const Icon = item.icon;
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    title={item.label}
                    className={cn(
                      'flex items-center gap-3 rounded-lg px-3 py-2.5 transition-colors',
                      isActive
                        ? 'bg-gradient-to-r from-primary-500 to-fuchsia-600 text-white shadow-md shadow-primary-900/20'
                        : 'text-gray-600 hover:bg-white/60 dark:text-gray-300 dark:hover:bg-white/10'
                    )}
                    aria-current={isActive ? 'page' : undefined}
                  >
                    <Icon className="h-[18px] w-[18px] flex-shrink-0" strokeWidth={2} />
                    {/* Keeps the label in the accessible name even when only the icon is drawn. */}
                    <span className="sr-only text-sm font-medium lg:not-sr-only">{item.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      </div>
    </aside>
  );
}
