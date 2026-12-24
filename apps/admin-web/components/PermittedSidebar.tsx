'use client';

import DashboardSidebar, { navigationItems } from '@/components/DashboardSidebar';
import { useMe } from '@/hooks/useMe';
import { navVisible } from '@/lib/permissions';
import { usePrefs } from '@/hooks/usePrefs';

/**
 * The sidebar filtered by what the signed-in operator may open. Gated items stay hidden until `me` is known,
 * so a restricted operator never sees them flash. This only decides what to show: admin-api answers 403 for a
 * page opened directly, and the page then says "Nemate dozvolu".
 */
export default function PermittedSidebar() {
  const { data: me } = useMe();
  const { hiddenNav } = usePrefs();
  return <DashboardSidebar items={navigationItems.filter((item) => navVisible(me, item) && !hiddenNav.includes(item.href))} />;
}
