'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { dashboardSchema } from '@/lib/schemas';

export function useDashboard() {
  return useQuery({
    queryKey: ['dashboard'],
    queryFn: () => api('GET', 'dashboard', { schema: dashboardSchema }),
  });
}
