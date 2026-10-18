'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { GlassCard } from '@/components/glass/GlassCard';
import { useMe } from '@/hooks/useMe';
import { can } from '@/lib/permissions';

interface DockAction {
  label: string;
  href: string;
  /** The same permission the destination page checks before offering the flow. */
  permission: string;
  primary?: boolean;
}

/**
 * The floating quick actions. Each one is a plain link to an EXISTING flow; the dock owns no dialog or form, so
 * there is no second copy of any behaviour to keep in step.
 *
 * Where the flow needs a parent that the current page does not name, the link goes one step earlier instead of
 * guessing: a subscription belongs to a client, an invite or installation to a subscription. Standing on that
 * parent (/clients/:id, /subscriptions/:id) the link goes straight to the flow; anywhere else it opens the client
 * list, where the operator picks the parent.
 */
function actionsFor(pathname: string | null): DockAction[] {
  const path = pathname ?? '';
  const client = /^\/clients\/([^/]+)/.exec(path);
  const subscription = /^\/subscriptions\/([^/]+)/.exec(path);
  // `new` is a placeholder id in /clients/:id/subscriptions/new, not a client.
  const clientId = client && client[1] !== 'new' ? client[1] : null;
  const subscriptionId = subscription ? subscription[1] : null;
  const onSubscription = (action: string) => (subscriptionId ? `/subscriptions/${subscriptionId}?action=${action}` : '/clients');
  return [
    { label: '＋ Klijent', href: '/clients?new=1', permission: 'client.write' },
    {
      label: '＋ Pretplata',
      href: clientId ? `/clients/${clientId}/subscriptions/new` : '/clients',
      permission: 'subscription.write',
    },
    { label: 'Pozivnica', href: onSubscription('invite'), permission: 'subscription.write' },
    { label: '＋ Instalacija', href: onSubscription('installation'), permission: 'installation.create', primary: true },
  ];
}

/** @param inert True while the phone drawer is open: the dock sits outside .shell-main, so it is made inert separately. */
export default function QuickActionsDock({ inert = false }: { inert?: boolean }) {
  const { data: me } = useMe();
  const pathname = usePathname();
  // Hidden until `me` is known (like the sidebar's gated items) and entirely absent when nothing is permitted,
  // so an empty glass pill never floats over the page.
  const actions = actionsFor(pathname).filter((a) => can(me, a.permission));
  if (actions.length === 0) return null;

  return (
    <GlassCard as="nav" className="dock" aria-label="Brze akcije" inert={inert}>
      {actions.map((a) => (
        <Link key={a.label} href={a.href} className={`dock-action spring-press${a.primary ? ' dock-action-primary' : ''}`}>
          {a.label}
        </Link>
      ))}
    </GlassCard>
  );
}
