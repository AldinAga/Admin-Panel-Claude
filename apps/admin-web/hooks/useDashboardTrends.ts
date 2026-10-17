'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { dashboardTrendsSchema } from '@/lib/schemas';

export type TrendWindow = 7 | 30;

/**
 * Daily history for the dashboard charts. The window is part of the key, so switching the period issues a new
 * request. The previous window is deliberately NOT kept as placeholder: every label and delta on screen is derived
 * from the payload, and old numbers under a new period label would be a lie.
 */
export function useDashboardTrends(days: TrendWindow) {
  return useQuery({
    queryKey: ['dashboard', 'trends', days],
    queryFn: () => api('GET', `dashboard/trends?days=${days}`, { schema: dashboardTrendsSchema }),
  });
}
