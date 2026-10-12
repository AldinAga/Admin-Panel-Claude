'use client';

import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '@/lib/api';
import { meSchema, type Me } from '@/lib/schemas';
import { scheduleRefresh } from '@/lib/session-client';

// Mirrors session-client's 30-minute threshold; the extra second keeps a timer
// that fires a hair early from landing on the wrong side of `scheduleRefresh`'s check.
const REFRESH_LEAD_MS = 30 * 60 * 1000;
const TIMER_MARGIN_MS = 1000;
// setTimeout stores its delay in a signed 32-bit int: anything longer fires immediately (Node warns with
// TimeoutOverflowWarning). Real sessions live at most 24 h, but a far-future deadline must not turn into a refresh storm.
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The signed-in operator. Uses the BFF's own `/api/auth/me` because the
 * `/api/admin` proxy refuses `auth/*` on purpose.
 *
 * It also drives the proactive session refresh: `me.expiresAt` (added by the
 * BFF from its companion cookie) under 30 minutes away refreshes now, further
 * away sets one timer for the 30-minute mark. `scheduleRefresh` is
 * single-flight, so several mounted consumers still cause one refresh; after a
 * successful one `me` is re-read, which delivers the new deadline and re-arms.
 */
export function useMe() {
  const queryClient = useQueryClient();
  const query = useQuery<Me>({
    queryKey: ['me'],
    queryFn: () => apiRequest('GET', '/api/auth/me', { schema: meSchema }),
    staleTime: 60_000,
  });

  const expiresAt = query.data?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const refresh = () => {
      void scheduleRefresh(expiresAt).then((times) => {
        // Only a successful refresh changes the deadline; a failed one must not re-fetch in a loop.
        if (times) void queryClient.invalidateQueries({ queryKey: ['me'] });
      });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Re-evaluated on every firing: a clamped timer wakes up early, finds the deadline still far away and re-arms.
    const arm = () => {
      const wait = Date.parse(expiresAt) - Date.now() - REFRESH_LEAD_MS;
      if (wait <= 0) {
        refresh();
        return;
      }
      timer = setTimeout(arm, Math.min(wait + TIMER_MARGIN_MS, MAX_TIMER_MS));
    };
    arm();
    return () => clearTimeout(timer);
  }, [expiresAt, queryClient]);

  return query;
}
