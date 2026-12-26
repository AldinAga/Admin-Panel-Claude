'use client';

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import { alertTestResultSchema, outboxPageSchema } from '@/lib/schemas';

export function useOutbox(stuck: boolean, cursor?: string) {
  const params = new URLSearchParams({ stuck: String(stuck) });
  if (cursor) params.set('cursor', cursor);
  withPageSize(params);
  return useQuery({
    queryKey: ['outbox', stuck, cursor ?? null],
    queryFn: () => api('GET', `outbox?${params.toString()}`, { schema: outboxPageSchema }),
    placeholderData: keepPreviousData,
  });
}

export function useOutboxActions() {
  const queryClient = useQueryClient();
  return {
    async discard(seq: number, reason: string, totp: string): Promise<void> {
      await api('POST', `outbox/${seq}/discard`, { body: { reason }, totp, schema: z.unknown() });
      await queryClient.invalidateQueries({ queryKey: ['outbox'] });
      // The dashboard counts pending and stuck events.
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    },
    sendTestAlert() {
      return api('POST', 'alerts/test', { schema: alertTestResultSchema });
    },
    /** Re-read after the API says the world changed under us (e.g. `outbox_event_not_pending`). */
    refresh(): Promise<void> {
      return queryClient.invalidateQueries({ queryKey: ['outbox'] });
    },
  };
}
