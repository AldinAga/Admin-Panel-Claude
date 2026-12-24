'use client';

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import {
  createdInstallationSchema,
  installationDetailSchema,
  installationPageSchema,
  type CreatedInstallation,
} from '@/lib/schemas';

export type InstallationKind = 'on_prem' | 'hosted';

// A subscription is limited to a handful of installations; one page of this size shows them all.
export const SUBSCRIPTION_INSTALLATIONS_LIMIT = 100;

export function useInstallation(id: string) {
  return useQuery({
    queryKey: ['installations', 'detail', id],
    queryFn: () => api('GET', `installations/${encodeURIComponent(id)}`, { schema: installationDetailSchema }),
  });
}

export interface InstallationFilters {
  status: string;
  productId: string;
  clientId: string;
  licenceState: string;
}

export function useInstallationList(filters: InstallationFilters, cursor?: string) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  if (cursor) params.set('cursor', cursor);
  withPageSize(params);
  const qs = params.toString();
  return useQuery({
    queryKey: ['installations', 'list', filters, cursor ?? null],
    queryFn: () => api('GET', `installations${qs ? `?${qs}` : ''}`, { schema: installationPageSchema }),
    placeholderData: keepPreviousData,
  });
}

export function useSubscriptionInstallations(subscriptionId: string, enabled = true) {
  return useQuery({
    queryKey: ['installations', 'by-subscription', subscriptionId],
    queryFn: () =>
      api(
        'GET',
        `installations?subscriptionId=${encodeURIComponent(subscriptionId)}&limit=${SUBSCRIPTION_INSTALLATIONS_LIMIT}`,
        { schema: installationPageSchema }
      ),
    enabled,
  });
}

/**
 * Create and revoke are plain async functions, not useMutation: a mutation keeps its result in the mutation
 * cache, and the create result carries the plaintext activation code that must live only in the dialog showing
 * it. The caller passes the returned value straight to OneTimeSecret; nothing here stores it.
 */
export function useInstallationActions() {
  const queryClient = useQueryClient();
  return {
    async create(subscriptionId: string, input: { kind: InstallationKind; name: string }): Promise<CreatedInstallation> {
      const created = await api('POST', `subscriptions/${encodeURIComponent(subscriptionId)}/installations`, {
        body: input,
        schema: createdInstallationSchema,
      });
      // Not awaited: the activation code exists only in this return value. If the list refetch hit a 401,
      // the session handler would unload the page before the caller could show it, and it would be lost.
      void queryClient.invalidateQueries({ queryKey: ['installations'] });
      // Subscription lists show an installation count.
      void queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
      return created;
    },
    async revoke(id: string, reason: string, totp: string): Promise<void> {
      await api('POST', `installations/${encodeURIComponent(id)}/revoke`, {
        body: { reason },
        totp,
        schema: z.unknown(),
      });
      await queryClient.invalidateQueries({ queryKey: ['installations'] });
      void queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
    },
    /** Re-read after the API says the world changed under us (e.g. `already_revoked`). */
    refresh(): Promise<void> {
      return queryClient.invalidateQueries({ queryKey: ['installations'] });
    },
  };
}
