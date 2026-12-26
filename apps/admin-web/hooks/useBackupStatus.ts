'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { backupStatusSchema } from '@/lib/schemas';

/** Last verified backup of the Central Admin. Refreshed every 5 minutes; the dashboard hides the card if it cannot be read. */
export function useBackupStatus() {
  return useQuery({
    queryKey: ['dashboard', 'backup'],
    queryFn: () => api('GET', 'dashboard/backup', { schema: backupStatusSchema }),
    refetchInterval: 300_000,
  });
}
