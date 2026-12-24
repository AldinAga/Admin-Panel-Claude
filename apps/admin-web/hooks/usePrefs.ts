'use client';

import { useSyncExternalStore } from 'react';
import { DEFAULT_PREFS, getPrefs, subscribePrefs, type Prefs } from '@/lib/prefs';

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribePrefs, getPrefs, () => DEFAULT_PREFS);
}
