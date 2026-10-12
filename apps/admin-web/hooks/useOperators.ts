'use client';

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '@/lib/api';
import { createdOperatorSchema, operatorPageSchema, type CreatedOperator } from '@/lib/schemas';

export function useOperators(cursor?: string) {
  return useQuery({
    queryKey: ['operators', cursor ?? null],
    queryFn: () => api('GET', `operators${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { schema: operatorPageSchema }),
    placeholderData: keepPreviousData,
  });
}

export interface NewOperatorInput {
  email: string;
  name: string;
  password: string;
  roles: string[];
}

/**
 * Create returns the otpauth address, which embeds the new operator's TOTP secret, so like the installation
 * actions these are plain async functions rather than useMutation: a mutation would keep the secret in the
 * mutation cache after the dialog is gone. The caller hands the result straight to OtpauthQr.
 */
export function useOperatorActions() {
  const queryClient = useQueryClient();
  return {
    async create(input: NewOperatorInput, totp: string): Promise<CreatedOperator> {
      const created = await api('POST', 'operators', { body: input, totp, schema: createdOperatorSchema });
      await queryClient.invalidateQueries({ queryKey: ['operators'] });
      return created;
    },
    async update(id: string, changes: { roles?: string[]; status?: 'active' | 'disabled' }, totp: string): Promise<void> {
      await api('PATCH', `operators/${encodeURIComponent(id)}`, { body: changes, totp, schema: z.unknown() });
      await queryClient.invalidateQueries({ queryKey: ['operators'] });
    },
  };
}
