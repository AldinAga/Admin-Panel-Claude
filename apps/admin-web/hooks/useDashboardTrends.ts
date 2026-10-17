'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { dashboardTrendsSchema } from '@/lib/schemas';

export type TrendWindow = 7 | 30;

/**
 * Daily history for the dashboard charts. The window is part of the key, so switching the period issues a new
 * request; the previous window stays on screen until it arrives (no flash of an empty chart on every click).
 */
export function useDashboardTrends(days: TrendWindow) {
  return useQuery({
    queryKey: ['dashboard', 'trends', days],
    queryFn: () => api('GET', `dashboard/trends?days=${days}`, { schema: dashboardTrendsSchema }),
    placeholderData: keepPreviousData,
  });
}
