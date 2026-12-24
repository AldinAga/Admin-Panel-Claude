import fs from 'node:fs';
import path from 'node:path';

// Test support (not part of the build): reads the cloud-api source of Ugostiteljski POS as TEXT and extracts what
// pos-contract.spec.ts needs: which mutating routes a POS key may reach (@AllowApiKey, not @RejectApiKey, class
// level overridden by method level exactly as api-key-allowlist.spec.ts of the POS does), the GET routes, and the
// body of each reachable route (DTO class or inline type of the handler). Kept free of TypeScript-only syntax so
// it also runs with `node` directly. Regenerate the snapshot: UPDATE_POS_SNAPSHOT=1 npx jest pos-contract

export interface FieldShape {
  optional: boolean;
  int?: boolean;
  enum?: string[];
  nested?: Record<string, FieldShape>;
}
export interface BodyShape {
  from: string;
  fields: Record<string, FieldShape>;
}
export interface PosContract {
  source: { repo: string; branch: string; commit: string };
  // Mutating routes a POS key can reach, with the body of each.
  mutations: Record<string, { body: BodyShape | null }>;
  // GET routes under the areas the tools read.
  gets: string[];
}

export const GET_AREAS = ['catalog', 'inventory', 'areas', 'tables', 'roster', 'employees', 'modules', 'orders', 'locations'];

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.ts') && !/\.(spec|e2e-spec)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

// Index of text after the bracket that closes the one at `open` (which must be one of ( { [ ).
function closing(text: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  const opener = text[open];
  const closer = pairs[opener];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === opener) depth++;
    else if (text[i] === closer && --depth === 0) return i + 1;
  }
  throw new Error('unbalanced brackets');
}

// Splits at ; or , or a line end that sits at bracket depth 0.
function topLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if ('({[<'.includes(ch)) depth++;
    if (')}]>'.includes(ch)) depth--;
    if (depth === 0 && (ch === ';' || ch === ',' || ch === '\n')) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  return parts.map((x) => x.trim()).filter(Boolean);
}

export class PosSource {
  private readonly files: Record<string, string> = {};
  readonly root: string;
  constructor(root: string) {
    this.root = root;
    for (const f of walk(path.join(root, 'apps', 'cloud-api', 'src'))) this.files[f] = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
  }

  private consts(name: string): string[] | undefined {
    for (const t of Object.values(this.files)) {
      const m = new RegExp(`export const ${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(t);
      if (m) return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
    }
    return undefined;
  }

  private classBody(name: string): string | undefined {
    for (const t of Object.values(this.files)) {
      const m = new RegExp(`export class ${name}\\b[^{]*\\{`).exec(t);
      if (m) {
        const open = m.index + m[0].length - 1;
        return t.slice(open + 1, closing(t, open) - 1);
      }
    }
    return undefined;
  }

  private dtoFields(name: string, depth = 0): Record<string, FieldShape> {
    const body = this.classBody(name);
    if (body === undefined) throw new Error(`class ${name} not found`);
    const fields: Record<string, FieldShape> = {};
    let decos: string[] = [];
    for (const line of body.split('\n')) {
      const d = /^\s{2}@(\w+)\((.*)$/.exec(line);
      if (d) {
        decos.push(`${d[1]}(${d[2]}`);
        continue;
      }
      const f = /^\s{2}(\w+)(\?|!)?:\s*(.+?);\s*$/.exec(line);
      if (!f) continue;
      const shape: FieldShape = { optional: f[2] === '?' || decos.some((x) => x.startsWith('IsOptional(')) };
      if (decos.some((x) => x.startsWith('IsInt('))) shape.int = true;
      const isIn = decos.map((x) => /^IsIn\((\w+)\)/.exec(x)).find(Boolean);
      if (isIn) shape.enum = this.consts(isIn[1]) ?? undefined;
      const nestedType = decos.map((x) => /^Type\(\(\) => (\w+)\)/.exec(x)).find(Boolean);
      if (nestedType && depth < 3) shape.nested = this.dtoFields(nestedType[1], depth + 1);
      fields[f[1]] = shape;
      decos = [];
    }
    return fields;
  }

  private inlineFields(text: string): Record<string, FieldShape> {
    const fields: Record<string, FieldShape> = {};
    for (const part of topLevel(text)) {
      const m = /^(\w+)(\?)?\s*:\s*([\s\S]+)$/.exec(part);
      if (!m) continue;
      const shape: FieldShape = { optional: m[2] === '?' };
      const brace = m[3].indexOf('{');
      if (brace >= 0 && !m[3].startsWith('Record<')) shape.nested = this.inlineFields(m[3].slice(brace + 1, closing(m[3], brace) - 1));
      fields[m[1]] = shape;
    }
    return fields;
  }

  private bodyOf(signature: string): BodyShape | null {
    const at = signature.indexOf('@Body(');
    if (at < 0) return null;
    const afterDecorator = closing(signature, at + 5);
    if (signature.slice(at + 6, afterDecorator - 1).trim() !== '') return { from: 'single-field', fields: {} };
    const m = /^\s*\w+\??\s*:\s*/.exec(signature.slice(afterDecorator));
    if (!m) throw new Error('cannot read the body type');
    const rest = signature.slice(afterDecorator + m[0].length);
    if (rest.startsWith('{')) return { from: 'inline', fields: this.inlineFields(rest.slice(1, closing(rest, 0) - 1)) };
    const cls = /^([A-Za-z_]\w*)/.exec(rest);
    if (!cls) throw new Error('cannot read the body type');
    return { from: `dto:${cls[1]}`, fields: this.dtoFields(cls[1]) };
  }

  extract(meta: { repo: string; branch: string; commit: string }): PosContract {
    const mutations: PosContract['mutations'] = {};
    const gets = new Set<string>();
    for (const [file, text] of Object.entries(this.files)) {
      if (!file.endsWith('.controller.ts')) continue;
      const lines = text.split('\n');
      const offsets: number[] = [];
      lines.reduce((at, l) => (offsets.push(at), at + l.length + 1), 0);
      let classDecos: string[] = [];
      let base: string | null | undefined;
      let classAllow = false;
      let classReject = false;
      let pending: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const top = /^@(\w+)\((.*)$/.exec(line);
        if (top) {
          classDecos.push(`${top[1]}(${top[2]}`);
          continue;
        }
        if (/^export class \w+/.test(line)) {
          const c = classDecos.find((x) => x.startsWith('Controller('));
          const lit = c ? /^Controller\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)/.exec(c) : null;
          base = c ? (lit ? (lit[1] ?? lit[2] ?? '') : null) : undefined;
          classAllow = classDecos.some((x) => x.startsWith('AllowApiKey('));
          classReject = classDecos.some((x) => x.startsWith('RejectApiKey('));
          if (base === null && classAllow) throw new Error(`${path.basename(file)}: AllowApiKey on a controller whose path is not a literal`);
          classDecos = [];
          pending = [];
          continue;
        }
        if (base === undefined) continue;
        const deco = /^ {2}@(\w+)\((.*)$/.exec(line);
        if (deco) {
          pending.push(`${deco[1]}(${deco[2]}`);
          continue;
        }
        if (!/^ {2}(?:(?:async|private|public|static)\s+)*\w+\s*\(/.test(line)) continue;
        const route = pending.map((x) => /^(Get|Post|Put|Patch|Delete)\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)/.exec(x)).find(Boolean);
        const flags = pending;
        pending = [];
        if (!route || base === null) continue;
        const open = text.indexOf('(', offsets[i]);
        const signature = text.slice(open, closing(text, open));
        const verb = route[1].toUpperCase();
        const sub = route[2] ?? route[3] ?? '';
        const id = `${verb} /${[base, sub].map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}`;
        const allow = flags.some((x) => x.startsWith('AllowApiKey(')) || classAllow;
        const reject = flags.some((x) => x.startsWith('RejectApiKey(')) || classReject;
        if (verb === 'GET') {
          // A key reads everything except the routes marked @RejectApiKey (for example the table QR token).
          if (!reject && GET_AREAS.includes(id.split('/')[1])) gets.add(id);
          continue;
        }
        if (allow && !reject) mutations[id] = { body: this.bodyOf(signature) };
      }
    }
    const sorted = Object.fromEntries(Object.entries(mutations).sort(([a], [b]) => a.localeCompare(b)));
    return { source: meta, mutations: sorted, gets: [...gets].sort() };
  }
}
