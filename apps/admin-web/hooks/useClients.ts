'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import { clientPageSchema, clientSchema, installationPageSchema, subscriptionPageSchema } from '@/lib/schemas';

export type ClientStatusFilter = 'active' | 'archived' | '';

/** Body for create/patch. Optional text fields are sent as strings; the API stores a blank one as null. */
export interface ClientInput {
  name?: string;
  legalName?: string;
  pib?: string;
  registrationNumber?: string;
  address?: string;
  contactEmail?: string;
  sefId?: string;
  notes?: string;
  status?: 'active' | 'archived';
}

// The related lists on the detail page show one page at this size; the page says so when there is more.
export const RELATED_LIMIT = 200;

export function useClients(status: ClientStatusFilter, cursor?: string, { table = false }: { table?: boolean } = {}) {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (cursor) params.set('cursor', cursor);
  // Dropdowns use this list too, and what they offer must not depend on a table setting.
  if (table) withPageSize(params);
  const qs = params.toString();
  return useQuery({
    queryKey: ['clients', 'list', status || null, cursor ?? null, params.get('limit')],
    queryFn: () => api('GET', `clients${qs ? `?${qs}` : ''}`, { schema: clientPageSchema }),
    placeholderData: keepPreviousData,
  });
}

/** Server-side name search over active clients, so a client past the first page is still found. */
export function useClientSearch(q: string) {
  const term = q.trim();
  return useQuery({
    queryKey: ['clients', 'search', term],
    queryFn: () => api('GET', `clients?status=active&q=${encodeURIComponent(term)}`, { schema: clientPageSchema }),
    enabled: term !== '',
    placeholderData: keepPreviousData,
  });
}

export function useClient(id: string) {
  return useQuery({
    queryKey: ['clients', 'detail', id],
    queryFn: () => api('GET', `clients/${encodeURIComponent(id)}`, { schema: clientSchema }),
  });
}

export function useClientSubscriptions(clientId: string) {
  return useQuery({
    queryKey: ['subscriptions', 'by-client', clientId],
    queryFn: () =>
      api('GET', `subscriptions?clientId=${encodeURIComponent(clientId)}&limit=${RELATED_LIMIT}`, {
        schema: subscriptionPageSchema,
      }),
  });
}

export function useClientInstallations(clientId: string) {
  return useQuery({
    queryKey: ['installations', 'by-client', clientId],
    queryFn: () =>
      api('GET', `installations?clientId=${encodeURIComponent(clientId)}&limit=${RELATED_LIMIT}`, {
        schema: installationPageSchema,
      }),
  });
}

export function useCreateClient() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ClientInput) => api('POST', 'clients', { body: input, schema: clientSchema }),
    // Every client query (all list filters/pages and the details) is under ['clients'], so one prefix covers both.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['clients'] }),
  });
}

export function useUpdateClient(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ClientInput) =>
      api('PATCH', `clients/${encodeURIComponent(id)}`, { body: input, schema: clientSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['clients'] }),
  });
}
