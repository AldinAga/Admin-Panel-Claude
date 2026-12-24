// Personal, per-device settings. They live in localStorage and never reach the server. No React here: server
// components import the pre-paint script from this file; the hook is in hooks/usePrefs.ts.

/** Allowed values per setting; the first one is the default. */
export const CHOICES = {
  accent: ['amber', 'blue', 'green', 'violet'],
  scale: ['normal', 'small', 'large'],
  density: ['comfortable', 'compact'],
  corners: ['round', 'sharp'],
  motion: ['system', 'off'],
  menu: ['narrow', 'wide'],
  stripes: ['off', 'on'],
  dock: ['on', 'off'],
  welcome: ['on', 'off'],
  loginBackdrop: ['on', 'off'],
  period: ['today', '7', '30'],
  // Every list accepts these; the billing lists stop at 100, so nothing higher is offered.
  pageSize: ['50', '25', '100'],
  dateFormat: ['dmy', 'long', 'iso'],
  thousands: ['dot', 'space'],
} as const;

type Key = keyof typeof CHOICES;
export type Prefs = { [K in Key]: (typeof CHOICES)[K][number] } & {
  /** Menu links the operator chose to hide. */
  hiddenNav: string[];
  /** Dashboard panels the operator chose to hide. */
  hiddenPanels: string[];
};

export const DEFAULT_PREFS: Prefs = {
  ...(Object.fromEntries(Object.entries(CHOICES).map(([k, v]) => [k, v[0]])) as Omit<Prefs, 'hiddenNav' | 'hiddenPanels'>),
  hiddenNav: [],
  hiddenPanels: [],
};

const STORAGE_KEY = 'ap_prefs';
/** Settings that CSS reads from <html data-*>. */
const ON_ROOT = ['accent', 'scale', 'density', 'corners', 'motion', 'menu', 'stripes'] as const;

/** Runs before the first paint (inline in the root layout), so a reload does not flash the default look. */
export const PREPAINT_SCRIPT = `try{var p=JSON.parse(localStorage.getItem('${STORAGE_KEY}')||'{}'),k=${JSON.stringify(ON_ROOT)};for(var i=0;i<k.length;i++){var v=p[k[i]];if(typeof v==='string'&&/^[a-z]+$/.test(v))document.documentElement.setAttribute('data-'+k[i],v)}}catch(e){}`;

/** Anything in storage may be stale or hand-edited: keep only known values. */
function parse(raw: string | null): Prefs {
  let stored: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(raw ?? '{}');
    if (value && typeof value === 'object') stored = value as Record<string, unknown>;
  } catch {
    // Not JSON: fall back to the defaults.
  }
  const prefs: Record<string, unknown> = { ...DEFAULT_PREFS };
  for (const key of Object.keys(CHOICES) as Key[]) {
    if ((CHOICES[key] as readonly unknown[]).includes(stored[key])) prefs[key] = stored[key];
  }
  for (const key of ['hiddenNav', 'hiddenPanels'] as const) {
    const list = stored[key];
    if (Array.isArray(list)) prefs[key] = list.filter((v): v is string => typeof v === 'string');
  }
  return prefs as unknown as Prefs;
}

let cached: { raw: string | null; prefs: Prefs } = { raw: null, prefs: DEFAULT_PREFS };

export function getPrefs(): Prefs {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    // Server render, or storage blocked by the browser.
  }
  if (raw !== cached.raw) cached = { raw, prefs: parse(raw) };
  return cached.prefs;
}

const listeners = new Set<() => void>();

export function applyPrefs(prefs: Prefs = getPrefs()): void {
  for (const key of ON_ROOT) document.documentElement.setAttribute(`data-${key}`, prefs[key]);
}

export function setPrefs(patch: Partial<Prefs> | 'reset'): void {
  try {
    if (patch === 'reset') window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...getPrefs(), ...patch }));
  } catch {
    return; // Storage is blocked: nothing can be remembered.
  }
  applyPrefs();
  listeners.forEach((notify) => notify());
}

export function subscribePrefs(notify: () => void) {
  // Another tab of the panel changed a setting.
  const onStorage = () => {
    applyPrefs();
    notify();
  };
  listeners.add(notify);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(notify);
    window.removeEventListener('storage', onStorage);
  };
}

/** False when the device asks for reduced motion, the operator switched it off, or the browser cannot tell. */
export function motionAllowed(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return getPrefs().motion !== 'off' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Adds `limit` to a table's list request, unless the endpoint already defaults to it (billing lists use 25). */
export function withPageSize(params: URLSearchParams, apiDefault: '25' | '50' = '50'): URLSearchParams {
  const size = getPrefs().pageSize;
  if (size !== apiDefault) params.set('limit', size);
  return params;
}
