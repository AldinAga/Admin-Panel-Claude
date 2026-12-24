'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import { auditPageSchema } from '@/lib/schemas';

export interface AuditFilters {
  entityType?: string;
  entityId?: string;
}

export function useAudit(filters: AuditFilters, cursor?: string) {
  const params = new URLSearchParams();
  if (filters.entityType) params.set('entityType', filters.entityType);
  // The API refuses entityId alone (ids are only unique per type), so it is never sent without a type.
  if (filters.entityType && filters.entityId) params.set('entityId', filters.entityId);
  if (cursor) params.set('cursor', cursor);
  withPageSize(params);
  const qs = params.toString();

  return useQuery({
    queryKey: ['audit', filters.entityType ?? null, filters.entityType ? (filters.entityId ?? null) : null, cursor ?? null],
    queryFn: () => api('GET', `audit${qs ? `?${qs}` : ''}`, { schema: auditPageSchema }),
    // Keep the old page on screen while the next one loads so the table does not flash empty.
    placeholderData: keepPreviousData,
  });
}
