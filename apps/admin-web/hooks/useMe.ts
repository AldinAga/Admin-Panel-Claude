'use client';

import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '@/lib/api';
import { meSchema, type Me } from '@/lib/schemas';
import { scheduleRefresh } from '@/lib/session-client';

/**
 * The signed-in operator. Uses the BFF's own `/api/auth/me` because the
 * `/api/admin` proxy refuses `auth/*` on purpose.
 */
export function useMe() {
  return useQuery<Me>({
    queryKey: ['me'],
    queryFn: async () => {
      const me = await apiRequest('GET', '/api/auth/me', { schema: meSchema });
      if (me.expiresAt) void scheduleRefresh(me.expiresAt);
      return me;
    },
    staleTime: 60_000,
  });
}
