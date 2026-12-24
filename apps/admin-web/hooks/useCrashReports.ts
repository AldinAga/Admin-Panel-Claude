'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import { crashReportDetailSchema, crashReportPageSchema } from '@/lib/schemas';

export interface CrashReportFilters {
  productId: string;
  installationId: string;
}

export function useCrashReports(filters: CrashReportFilters, cursor?: string) {
  const params = new URLSearchParams();
  if (filters.productId) params.set('productId', filters.productId);
  if (filters.installationId) params.set('installationId', filters.installationId);
  if (cursor) params.set('cursor', cursor);
  withPageSize(params);
  const qs = params.toString();
  return useQuery({
    queryKey: ['crash-reports', 'list', filters.productId || null, filters.installationId || null, cursor ?? null],
    queryFn: () => api('GET', `crash-reports${qs ? `?${qs}` : ''}`, { schema: crashReportPageSchema }),
    placeholderData: keepPreviousData,
  });
}

export function useCrashReport(id: string) {
  return useQuery({
    queryKey: ['crash-reports', 'detail', id],
    queryFn: () => api('GET', `crash-reports/${encodeURIComponent(id)}`, { schema: crashReportDetailSchema }),
  });
}
