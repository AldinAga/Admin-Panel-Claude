'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '@/lib/api';
import {
  channelResultSchema,
  installationPageSchema,
  releasePageSchema,
  releaseTargetListSchema,
  setTargetResultSchema,
} from '@/lib/schemas';

export type ReleaseChannel = 'stable' | 'beta';

/** Exactly one of `installationId` and `channel` is set; the window is optional (both bounds or neither). */
export interface SetTargetInput {
  releaseId: string;
  installationId?: string;
  channel?: ReleaseChannel;
  windowStart?: string;
  windowEnd?: string;
  windowTz?: string;
}

export function useReleases(productId: string, cursor?: string) {
  const params = new URLSearchParams();
  if (productId) params.set('productId', productId);
  if (cursor) params.set('cursor', cursor);
  const qs = params.toString();
  return useQuery({
    queryKey: ['releases', 'list', productId || null, cursor ?? null],
    queryFn: () => api('GET', `releases${qs ? `?${qs}` : ''}`, { schema: releasePageSchema }),
    placeholderData: keepPreviousData,
    enabled: !!productId,
  });
}

export function useReleaseTargets(productId: string) {
  return useQuery({
    queryKey: ['releases', 'targets', productId || null],
    queryFn: () =>
      api('GET', `release-targets${productId ? `?productId=${encodeURIComponent(productId)}` : ''}`, {
        schema: releaseTargetListSchema,
      }),
    enabled: !!productId,
  });
}

// The installation picker shows one page of this size (the API has no name search); the dialog says so when there is more.
export const TARGET_INSTALLATIONS_LIMIT = 100;

export function useProductInstallations(productId: string) {
  return useQuery({
    queryKey: ['installations', 'by-product', productId],
    queryFn: () =>
      api('GET', `installations?productId=${encodeURIComponent(productId)}&limit=${TARGET_INSTALLATIONS_LIMIT}`, {
        schema: installationPageSchema,
      }),
    enabled: !!productId,
  });
}

export function useSetTarget() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SetTargetInput) => api('POST', 'release-targets', { body: input, schema: setTargetResultSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['releases'] }),
  });
}

export function useClearTarget() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api('DELETE', `release-targets/${encodeURIComponent(id)}`, { schema: z.unknown() }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['releases'] }),
  });
}

export function useSetChannel(installationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (channel: ReleaseChannel) =>
      api('PATCH', `installations/${encodeURIComponent(installationId)}/channel`, {
        body: { channel },
        schema: channelResultSchema,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['installations'] });
      void queryClient.invalidateQueries({ queryKey: ['fleet'] });
    },
  });
}
