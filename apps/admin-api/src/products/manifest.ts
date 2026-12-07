export type ExpiryMode = 'hard_lock' | 'safe_mode';

export interface ManifestModule {
  key: string;
  name: string;
  description?: string;
  depends_on: string[];
  core: boolean;
  remote_toggle: boolean;
  required_by_profile: string[];
}
export interface ManifestKeyedType {
  key: string;
  name: string;
  unit: string;
}
export type MetricValueType = 'number' | 'string' | 'boolean';
export interface MetricType {
  key: string;
  name: string;
  type: MetricValueType;
  unit?: string;
  warnAbove?: number;
  warnBelow?: number;
}
export interface Manifest {
  version: string;
  modules: ManifestModule[];
  limit_types: ManifestKeyedType[];
  metric_types: MetricType[];
  expiry_modes: ExpiryMode[];
}

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; problems: string[] };

// Same shape the catalogue tables are keyed by; a key outside it could never be
// referenced safely from a license or a plan.
const KEY = /^[a-z][a-z0-9_.]{1,63}$/;
// x.y.z with non-negative integers and no pre-release or build suffix: versions
// are ordered (a publish must be newer than the last one, Ruling R19), and only
// plain numeric triples have an unambiguous order. Leading zeros are refused as
// in semver, so '1.01.0' and '1.1.0' cannot both exist.
const SEMVER = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;

export const isSemver = (v: string): boolean => SEMVER.test(v);

// Numeric, field by field; both arguments must satisfy isSemver.
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}
const EXPIRY_MODES: readonly string[] = ['hard_lock', 'safe_mode'];

const MODULE_FIELDS = ['key', 'name', 'description', 'depends_on', 'core', 'remote_toggle', 'required_by_profile'];
const TYPE_FIELDS = ['key', 'name', 'unit'];
const TOP_FIELDS = ['version', 'modules', 'limit_types', 'metric_types', 'expiry_modes'];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

// Collects every problem instead of stopping at the first: a CI publisher
// fixing a manifest should not need one round trip per mistake. All messages
// are Serbian and name the offending key.
export function validateManifest(input: unknown, product: { defaultExpiryMode: string }): ManifestResult {
  if (!isRecord(input)) {
    return { ok: false, problems: ['Manifest mora biti JSON objekat.'] };
  }
  const problems: string[] = [];

  for (const k of Object.keys(input)) {
    if (!TOP_FIELDS.includes(k)) problems.push(`Nepoznato polje manifesta: "${k}".`);
  }

  let version = '';
  if (typeof input.version !== 'string' || !isSemver(input.version)) {
    problems.push('Polje "version" je obavezno i mora biti oblika x.y.z (nenegativni celi brojevi, bez sufiksa kao što je -beta).');
  } else {
    version = input.version;
  }

  const modules = parseModules(input.modules, problems);
  const limitTypes = parseTypes('limit_types', 'Tip limita', input.limit_types, problems);
  const metricTypes = parseMetricTypes(input.metric_types, problems);
  checkDependencies(modules, problems);

  const expiryModes: ExpiryMode[] = [];
  if (!Array.isArray(input.expiry_modes) || input.expiry_modes.length === 0) {
    problems.push('Polje "expiry_modes" mora biti neprazna lista.');
  } else {
    for (const m of input.expiry_modes) {
      if (typeof m !== 'string' || !EXPIRY_MODES.includes(m)) {
        problems.push(`Nepoznat režim isteka "${String(m)}" u polju "expiry_modes" (dozvoljeno: hard_lock, safe_mode).`);
      } else if (!expiryModes.includes(m as ExpiryMode)) {
        expiryModes.push(m as ExpiryMode);
      }
    }
    if (!input.expiry_modes.includes(product.defaultExpiryMode)) {
      problems.push(
        `Polje "expiry_modes" mora sadržati podrazumevani režim isteka proizvoda "${product.defaultExpiryMode}".`,
      );
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    manifest: { version, modules, limit_types: limitTypes, metric_types: metricTypes, expiry_modes: expiryModes },
  };
}

function parseModules(raw: unknown, problems: string[]): ManifestModule[] {
  if (!Array.isArray(raw)) {
    problems.push('Polje "modules" je obavezno i mora biti lista.');
    return [];
  }
  const out: ManifestModule[] = [];
  const seen = new Set<string>();
  raw.forEach((m, i) => {
    if (!isRecord(m)) {
      problems.push(`Modul na poziciji ${i + 1} mora biti objekat.`);
      return;
    }
    const key = typeof m.key === 'string' ? m.key : '';
    if (!KEY.test(key)) {
      problems.push(
        `Ključ modula "${String(m.key)}" nije ispravan (malo slovo na početku, zatim mala slova, cifre, tačka ili donja crta; 2 do 64 karaktera).`,
      );
    } else if (seen.has(key)) {
      problems.push(`Ključ modula "${key}" se pojavljuje više puta.`);
      return;
    } else {
      seen.add(key);
    }
    const label = key || `#${i + 1}`;
    for (const f of Object.keys(m)) {
      if (!MODULE_FIELDS.includes(f)) problems.push(`Modul "${label}" ima nepoznato polje "${f}".`);
    }
    if (!isText(m.name)) problems.push(`Modul "${label}": polje "name" je obavezno.`);
    if (m.description !== undefined && typeof m.description !== 'string') {
      problems.push(`Modul "${label}": polje "description" mora biti tekst.`);
    }
    if (m.depends_on !== undefined && !isStringList(m.depends_on)) {
      problems.push(`Modul "${label}": polje "depends_on" mora biti lista ključeva.`);
    }
    if (m.required_by_profile !== undefined && !isStringList(m.required_by_profile)) {
      problems.push(`Modul "${label}": polje "required_by_profile" mora biti lista tekstova.`);
    }
    for (const f of ['core', 'remote_toggle'] as const) {
      if (m[f] !== undefined && typeof m[f] !== 'boolean') {
        problems.push(`Modul "${label}": polje "${f}" mora biti true ili false.`);
      }
    }
    if (KEY.test(key)) {
      out.push({
        key,
        name: typeof m.name === 'string' ? m.name.trim() : '',
        ...(typeof m.description === 'string' ? { description: m.description } : {}),
        depends_on: isStringList(m.depends_on) ? [...new Set(m.depends_on)] : [],
        core: m.core === true,
        remote_toggle: m.remote_toggle === true,
        required_by_profile: isStringList(m.required_by_profile) ? [...new Set(m.required_by_profile)] : [],
      });
    }
  });
  return out;
}

function parseTypes(field: string, label: string, raw: unknown, problems: string[]): ManifestKeyedType[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`Polje "${field}" mora biti lista.`);
    return [];
  }
  const out: ManifestKeyedType[] = [];
  const seen = new Set<string>();
  raw.forEach((t, i) => {
    if (!isRecord(t)) {
      problems.push(`${label} na poziciji ${i + 1} mora biti objekat.`);
      return;
    }
    const key = typeof t.key === 'string' ? t.key : '';
    if (!KEY.test(key)) {
      problems.push(`Ključ "${String(t.key)}" u polju "${field}" nije ispravan (malo slovo na početku, zatim mala slova, cifre, tačka ili donja crta; 2 do 64 karaktera).`);
      return;
    }
    if (seen.has(key)) {
      problems.push(`Ključ "${key}" u polju "${field}" se pojavljuje više puta.`);
      return;
    }
    seen.add(key);
    for (const f of Object.keys(t)) {
      if (!TYPE_FIELDS.includes(f)) problems.push(`${label} "${key}" ima nepoznato polje "${f}".`);
    }
    if (!isText(t.name)) problems.push(`${label} "${key}": polje "name" je obavezno.`);
    if (!isText(t.unit)) problems.push(`${label} "${key}": polje "unit" je obavezno.`);
    out.push({
      key,
      name: typeof t.name === 'string' ? t.name.trim() : '',
      unit: typeof t.unit === 'string' ? t.unit.trim() : '',
    });
  });
  return out;
}

const METRIC_FIELDS = ['key', 'name', 'type', 'unit', 'warnAbove', 'warnBelow'];
const METRIC_VALUE_TYPES: readonly string[] = ['number', 'string', 'boolean'];

// D2. `lenient` is for reading a manifest stored before metric types had a
// `type`: a missing type reads as number and nothing is refused. A publish is
// strict.
export function parseMetricTypes(raw: unknown, problems: string[], lenient = false): MetricType[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push('Polje "metric_types" mora biti lista.');
    return [];
  }
  const out: MetricType[] = [];
  const seen = new Set<string>();
  raw.forEach((t, i) => {
    if (!isRecord(t)) {
      problems.push(`Tip metrike na poziciji ${i + 1} mora biti objekat.`);
      return;
    }
    const key = typeof t.key === 'string' ? t.key : '';
    if (!KEY.test(key)) {
      problems.push(`Ključ "${String(t.key)}" u polju "metric_types" nije ispravan (malo slovo na početku, zatim mala slova, cifre, tačka ili donja crta; 2 do 64 karaktera).`);
      return;
    }
    if (seen.has(key)) {
      problems.push(`Ključ "${key}" u polju "metric_types" se pojavljuje više puta.`);
      return;
    }
    seen.add(key);
    for (const f of Object.keys(t)) {
      if (!METRIC_FIELDS.includes(f)) problems.push(`Tip metrike "${key}" ima nepoznato polje "${f}".`);
    }
    if (!isText(t.name)) problems.push(`Tip metrike "${key}": polje "name" je obavezno.`);
    let type: MetricValueType = 'number';
    if (t.type === undefined && lenient) {
      // stored before D2: reads as number
    } else if (typeof t.type !== 'string' || !METRIC_VALUE_TYPES.includes(t.type)) {
      problems.push(`Tip metrike "${key}": polje "type" je obavezno (number, string ili boolean).`);
    } else {
      type = t.type as MetricValueType;
    }
    if (t.unit !== undefined && typeof t.unit !== 'string') problems.push(`Tip metrike "${key}": polje "unit" mora biti tekst.`);
    const metric: MetricType = { key, name: typeof t.name === 'string' ? t.name.trim() : '', type };
    if (typeof t.unit === 'string' && t.unit.trim() !== '') metric.unit = t.unit.trim();
    for (const f of ['warnAbove', 'warnBelow'] as const) {
      if (t[f] === undefined) continue;
      if (type !== 'number') problems.push(`Tip metrike "${key}": polje "${f}" je dozvoljeno samo za tip number.`);
      else if (typeof t[f] !== 'number' || !Number.isFinite(t[f])) problems.push(`Tip metrike "${key}": polje "${f}" mora biti broj.`);
      else metric[f] = t[f] as number;
    }
    out.push(metric);
  });
  return out;
}

function checkDependencies(modules: ManifestModule[], problems: string[]): void {
  const byKey = new Map(modules.map((m) => [m.key, m]));

  for (const m of modules) {
    for (const dep of m.depends_on) {
      const target = byKey.get(dep);
      if (!target) {
        problems.push(`Modul "${m.key}" zavisi od modula "${dep}" koji ne postoji u manifestu.`);
      } else if (m.core && !target.core) {
        // A core module is always on; it cannot rest on something an operator can switch off.
        problems.push(`Osnovni (core) modul "${m.key}" ne sme zavisiti od modula "${dep}" koji nije osnovni.`);
      }
    }
  }

  // Depth-first search; an edge into a node still on the stack closes a cycle.
  // Cycles are reported once each, de-duplicated by their set of members.
  const state = new Map<string, 'visiting' | 'done'>();
  const reported = new Set<string>();
  const stack: string[] = [];
  const visit = (key: string): void => {
    state.set(key, 'visiting');
    stack.push(key);
    for (const dep of byKey.get(key)?.depends_on ?? []) {
      if (!byKey.has(dep)) continue;
      if (state.get(dep) === 'visiting') {
        const cycle = stack.slice(stack.indexOf(dep));
        const id = [...cycle].sort().join('|');
        if (!reported.has(id)) {
          reported.add(id);
          problems.push(`Ciklična zavisnost modula: ${[...cycle, dep].map((k) => `"${k}"`).join(' -> ')}.`);
        }
      } else if (!state.has(dep)) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(key, 'done');
  };
  for (const m of modules) if (!state.has(m.key)) visit(m.key);
}
