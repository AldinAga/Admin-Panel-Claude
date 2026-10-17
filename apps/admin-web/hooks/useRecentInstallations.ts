'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { installationPageSchema } from '@/lib/schemas';

export const RECENT_INSTALLATIONS_LIMIT = 6;

/**
 * The newest installations for the dashboard card. The list endpoint orders by creation time (it has no
 * last-contact ordering), so this is "newly installed", and each row shows its own last contact.
 * `enabled` follows installation.read: without it the request would only produce a 403.
 */
export function useRecentInstallations(enabled: boolean) {
  return useQuery({
    queryKey: ['installations', 'recent'],
    queryFn: () => api('GET', `installations?limit=${RECENT_INSTALLATIONS_LIMIT}`, { schema: installationPageSchema }),
    enabled,
  });
}
