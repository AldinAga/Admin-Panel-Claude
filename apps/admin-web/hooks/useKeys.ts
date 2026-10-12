'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { keyListSchema, rotatedKeySchema } from '@/lib/schemas';

export function useKeys() {
  return useQuery({
    queryKey: ['keys'],
    queryFn: () => api('GET', 'keys', { schema: keyListSchema }),
  });
}

export function useKeyActions() {
  const queryClient = useQueryClient();
  return {
    /** Rotation needs a fresh TOTP. Throws the ApiError so the code dialog can show it. */
    async rotate(totp: string): Promise<{ newKeyId: string }> {
      const rotated = await api('POST', 'keys/rotate', { totp, schema: rotatedKeySchema });
      await queryClient.invalidateQueries({ queryKey: ['keys'] });
      // The dashboard shows the active key and the last rotation.
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      return rotated;
    },
    refresh(): Promise<void> {
      return queryClient.invalidateQueries({ queryKey: ['keys'] });
    },
  };
}
