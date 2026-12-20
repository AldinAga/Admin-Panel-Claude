'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { ApiError, apiRequest } from '@/lib/api';
import { demoConfigSchema, demoCreateSchema, demoCredentialsSchema, demoTenantsSchema, type DemoCredentials } from '@/lib/demo';

const retryUnlessAnswered = (count: number, error: unknown) => !(error instanceof ApiError) && count < 1;

export function useDemoConfig() {
  return useQuery({
    queryKey: ['demo', 'config'],
    queryFn: () => apiRequest('GET', '/api/demo/config', { schema: demoConfigSchema }),
    retry: retryUnlessAnswered,
  });
}

export function useDemoTenants() {
  return useQuery({
    queryKey: ['demo', 'tenants'],
    queryFn: () => apiRequest('GET', '/api/demo/tenants', { schema: demoTenantsSchema }),
    retry: retryUnlessAnswered,
  });
}

/**
 * Create and reset return a password and PINs, so like the operator and installation actions these are plain async
 * functions and not useMutation: a mutation would keep the credentials in its cache after the panel is closed. The
 * caller hands the result straight to the panel and never writes it into a query.
 */
export function useDemoActions() {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['demo', 'tenants'] });
  return {
    refresh,
    /** `null` means the same attempt had already created the demo (replayed): no credentials come back a second time. */
    async create(name: string, idempotencyKey: string): Promise<DemoCredentials | null> {
      const out = await apiRequest('POST', '/api/demo/tenants', {
        body: name ? { name } : {},
        headers: { 'Idempotency-Key': idempotencyKey },
        schema: demoCreateSchema,
      });
      void refresh();
      return 'password' in out ? out : null;
    },
    async reset(id: string): Promise<DemoCredentials> {
      const out = await apiRequest('POST', `/api/demo/tenants/${encodeURIComponent(id)}/reset`, { schema: demoCredentialsSchema });
      void refresh();
      return out;
    },
    async remove(id: string, typedName: string): Promise<void> {
      await apiRequest('DELETE', `/api/demo/tenants/${encodeURIComponent(id)}`, { body: { name: typedName }, schema: z.unknown() });
      void refresh();
    },
  };
}
