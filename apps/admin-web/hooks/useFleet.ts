'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import { fleetItemSchema, fleetPageSchema } from '@/lib/schemas';

export type FleetState = 'all' | 'silent' | 'ok';
export type FleetWarning = '' | 'silent' | 'stale_backup' | 'old_version' | 'lease_expiring';

export interface FleetFilters {
  productId: string;
  state: FleetState;
  warning: FleetWarning;
}

export function useFleet(filters: FleetFilters, cursor?: string) {
  const params = new URLSearchParams();
  if (filters.productId) params.set('productId', filters.productId);
  if (filters.state !== 'all') params.set('state', filters.state);
  if (filters.warning) params.set('warning', filters.warning);
  if (cursor) params.set('cursor', cursor);
  withPageSize(params);
  const qs = params.toString();
  return useQuery({
    queryKey: ['fleet', 'list', filters.productId || null, filters.state, filters.warning || null, cursor ?? null],
    queryFn: () => api('GET', `fleet${qs ? `?${qs}` : ''}`, { schema: fleetPageSchema }),
    placeholderData: keepPreviousData,
  });
}

export function useFleetItem(installationId: string) {
  return useQuery({
    queryKey: ['fleet', 'item', installationId],
    queryFn: () => api('GET', `fleet/${encodeURIComponent(installationId)}`, { schema: fleetItemSchema }),
  });
}
