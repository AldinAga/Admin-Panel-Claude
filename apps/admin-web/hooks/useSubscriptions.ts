'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { subscriptionDetailSchema, subscriptionSchema, type LimitValue } from '@/lib/schemas';

/** Body for create/PATCH. Periods are ISO timestamps; `limitOverrides` maps a limit key to an integer, or null for unlimited. */
export interface SubscriptionInput {
  planId?: string;
  extraModules?: string[];
  removedModules?: string[];
  limitOverrides?: Record<string, LimitValue>;
  status?: string;
  /** PATCH only; audit text for a status change (required when suspending or cancelling). */
  reason?: string;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  /** PATCH only: the end the operator saw; the server refuses with 409 period_changed when it has moved since. */
  expectedPeriodEnd?: string;
  /** PATCH only: the plan the operator saw; checked together with expectedPeriodEnd (409 period_changed). */
  expectedPlanId?: string;
  /** PATCH only: the status the operator saw; required when the PATCH changes status (409 status_changed when it has moved). */
  expectedStatus?: string;
}

export function useSubscription(id: string) {
  return useQuery({
    queryKey: ['subscriptions', 'detail', id],
    queryFn: () => api('GET', `subscriptions/${encodeURIComponent(id)}`, { schema: subscriptionDetailSchema }),
  });
}

export function useCreateSubscription(clientId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SubscriptionInput) =>
      api('POST', `clients/${encodeURIComponent(clientId)}/subscriptions`, { body: input, schema: subscriptionSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
}

export function useUpdateSubscription(clientId: string, id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SubscriptionInput) =>
      api('PATCH', `clients/${encodeURIComponent(clientId)}/subscriptions/${encodeURIComponent(id)}`, {
        body: input,
        schema: subscriptionSchema,
      }),
    // Returned (not fired) so mutateAsync resolves only after the detail has been re-read: the page re-keys
    // its form on that, and must see the saved values, not the stale ones.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
}
