'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { heartbeatDailySchema, heartbeatPageSchema } from '@/lib/schemas';

export const HEARTBEATS_PAGE = 20;

/** Newest first; the cursor is the sequence id of the last row of the page before. */
export function useHeartbeats(installationId: string, cursor?: string) {
  const params = new URLSearchParams({ limit: String(HEARTBEATS_PAGE) });
  if (cursor) params.set('cursor', cursor);
  return useQuery({
    queryKey: ['heartbeats', installationId, cursor ?? null],
    queryFn: () =>
      api('GET', `installations/${encodeURIComponent(installationId)}/heartbeats?${params.toString()}`, {
        schema: heartbeatPageSchema,
      }),
    placeholderData: keepPreviousData,
  });
}

export function useHeartbeatsDaily(installationId: string, days: 30 | 90 | 730 = 30) {
  return useQuery({
    queryKey: ['heartbeats-daily', installationId, days],
    queryFn: () =>
      api('GET', `installations/${encodeURIComponent(installationId)}/heartbeats/daily?days=${days}`, {
        schema: heartbeatDailySchema,
      }),
  });
}
