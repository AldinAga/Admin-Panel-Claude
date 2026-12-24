'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import {
  catalogueSchema,
  createdServiceTokenSchema,
  planPageSchema,
  planSchema,
  productPageSchema,
  productSchema,
  serviceTokenListSchema,
  type CreatedServiceToken,
  type LimitValue,
} from '@/lib/schemas';
import { z } from 'zod';

export type ProductStatusFilter = 'active' | 'archived' | '';

/** Body for product create/patch (key is create-only: the API refuses to change it). */
export interface ProductInput {
  key?: string;
  name?: string;
  status?: 'active' | 'archived';
  defaultExpiryMode?: string;
  deliveryKinds?: string[];
  leaseDays?: number;
  graceDays?: number;
}

/** Body for plan create/patch. `limits` maps a limit type key to an integer, or null for unlimited. */
export interface PlanInput {
  name?: string;
  modules?: string[];
  limits?: Record<string, LimitValue>;
  priceMinor?: number;
  currency?: string;
  period?: string;
  trialDays?: number;
  active?: boolean;
}

export type ServiceTokenRole = 'product_publisher' | 'hosted_service';

// A product has a handful of plans; the page shows one page of this size and says so when there is more.
export const PLANS_LIMIT = 200;

export function useProducts(status: ProductStatusFilter, cursor?: string, { table = false }: { table?: boolean } = {}) {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (cursor) params.set('cursor', cursor);
  // Dropdowns use this list too, and what they offer must not depend on a table setting.
  if (table) withPageSize(params);
  const qs = params.toString();
  return useQuery({
    queryKey: ['products', 'list', status || null, cursor ?? null, params.get('limit')],
    queryFn: () => api('GET', `products${qs ? `?${qs}` : ''}`, { schema: productPageSchema }),
    placeholderData: keepPreviousData,
  });
}

export function useProduct(id: string) {
  return useQuery({
    queryKey: ['products', 'detail', id],
    queryFn: () => api('GET', `products/${encodeURIComponent(id)}`, { schema: productSchema }),
  });
}

export function useCatalogue(productId: string) {
  return useQuery({
    queryKey: ['products', 'catalogue', productId],
    queryFn: () => api('GET', `products/${encodeURIComponent(productId)}/catalogue`, { schema: catalogueSchema }),
  });
}

export function useCreateProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ProductInput) => api('POST', 'products', { body: input, schema: productSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['products'] }),
  });
}

export function useUpdateProduct(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ProductInput) =>
      api('PATCH', `products/${encodeURIComponent(id)}`, { body: input, schema: productSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['products'] }),
  });
}

export function usePlans(productId: string, enabled = true) {
  return useQuery({
    queryKey: ['plans', 'by-product', productId],
    queryFn: () =>
      api('GET', `products/${encodeURIComponent(productId)}/plans?limit=${PLANS_LIMIT}`, { schema: planPageSchema }),
    enabled,
  });
}

export function useCreatePlan(productId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PlanInput) =>
      api('POST', `products/${encodeURIComponent(productId)}/plans`, { body: input, schema: planSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['plans'] }),
  });
}

export function useUpdatePlan(productId: string, planId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PlanInput) =>
      api('PATCH', `products/${encodeURIComponent(productId)}/plans/${encodeURIComponent(planId)}`, {
        body: input,
        schema: planSchema,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['plans'] }),
  });
}

export function useServiceTokens(productId: string, enabled = true) {
  return useQuery({
    queryKey: ['service-tokens', productId],
    queryFn: () =>
      api('GET', `products/${encodeURIComponent(productId)}/service-tokens`, { schema: serviceTokenListSchema }),
    enabled,
  });
}

/**
 * Minting and revoking are plain async functions, not useMutation: a mutation keeps its result in the
 * mutation cache, and the minted result carries the plaintext token that must live only in the dialog showing it.
 * The caller passes the returned value straight to OneTimeSecret; nothing here stores it.
 */
export function useServiceTokenActions(productId: string) {
  const queryClient = useQueryClient();
  const base = `products/${encodeURIComponent(productId)}/service-tokens`;
  return {
    async create(input: { role: ServiceTokenRole; name: string }, totp: string): Promise<CreatedServiceToken> {
      const created = await api('POST', base, { body: input, totp, schema: createdServiceTokenSchema });
      // Not awaited: the token exists only in this return value. If the list refetch hit a 401, the
      // session handler would unload the page before the caller could show it, and it would be lost.
      void queryClient.invalidateQueries({ queryKey: ['service-tokens', productId] });
      return created;
    },
    async revoke(tokenId: string, totp: string): Promise<void> {
      await api('DELETE', `${base}/${encodeURIComponent(tokenId)}`, { totp, schema: z.unknown() });
      await queryClient.invalidateQueries({ queryKey: ['service-tokens', productId] });
    },
  };
}
