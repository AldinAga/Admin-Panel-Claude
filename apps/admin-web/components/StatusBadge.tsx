import { cn } from '@/lib/utils';
import { statusLabel, statusTone, type StatusTone } from '@/lib/status-labels';

const TONE_CLASS: Record<StatusTone, string> = {
  good: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  warn: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  bad: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  neutral: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
};

export function StatusBadge({ status }: { status: string | null | undefined }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium',
        TONE_CLASS[statusTone(status)]
      )}
    >
      {statusLabel(status)}
    </span>
  );
}

export default StatusBadge;
