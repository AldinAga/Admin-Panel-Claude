'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { keyListSchema, revokedKeySchema, rotatedKeySchema } from '@/lib/schemas';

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
    /** Revoking a rotated-out key needs a fresh TOTP too. The API refuses the active key (409 key_is_current). */
    async revoke(keyId: string, totp: string): Promise<{ alreadyRetired: boolean }> {
      const revoked = await api('POST', `keys/${encodeURIComponent(keyId)}/revoke`, { totp, schema: revokedKeySchema });
      await queryClient.invalidateQueries({ queryKey: ['keys'] });
      return revoked;
    },
    refresh(): Promise<void> {
      return queryClient.invalidateQueries({ queryKey: ['keys'] });
    },
  };
}
