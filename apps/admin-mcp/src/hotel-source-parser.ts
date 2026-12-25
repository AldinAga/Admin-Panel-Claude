import fs from 'node:fs';
import path from 'node:path';

// Test support (not part of the build): reads the hotel repository (Hotelski sistem) as TEXT and extracts what
// hotel-contract.spec.ts compares with its snapshot: the routes the hotel marks @AllowApiKey, the fields it refuses a
// key on those routes (refuseKeyFields), the GET routes, and the tables of docs/contracts/mcp-keys.md (write-open,
// rejected). The hotel validates bodies by hand (no DTO classes), so the shape of each body lives in the snapshot,
// written from the services, and this reader only checks that every snapshot field still appears in the service.

export interface HotelFieldShape {
  optional: boolean;
  int?: boolean;
  enum?: string[];
  // Where the enum values live: "<file under the hotel repo>#<exported const array>".
  enumFrom?: string;
  nullable?: boolean;
  // The hotel refuses this field to a key (api_key_field_closed): it exists on the route but no tool may send it.
  keyClosed?: boolean;
  // Fields of an object, or of each item of an array.
  nested?: Record<string, HotelFieldShape>;
  array?: boolean;
}
export interface HotelBodyShape {
  // The service file that reads the body (relative to the hotel repo).
  from: string;
  fields: Record<string, HotelFieldShape>;
}
export interface HotelContract {
  source: { repo: string; branch: string; pr: number; commit: string };
  // Routes a write key may change (@AllowApiKey), with the licence module and action.
  open: Record<string, { module: string; action: string }>;
  // Fields a key may not send, per open route.
  closedFields: Record<string, string[]>;
  // Routes the hotel refuses to every key (docs/contracts/mcp-keys.md, "Rejected").
  rejected: string[];
  // GET routes the tools read.
  gets: string[];
  bodies: Record<string, HotelBodyShape>;
}

export interface ControllerRoute {
  route: string;
  allow: boolean;
  reject: boolean;
  closedFields: string[];
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.ts') && !/\.(spec|e2e-spec)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

const join = (...parts: string[]): string => '/' + parts.map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');
const strings = (text: string): string[] => [...text.matchAll(/'([^']*)'/g)].map((m) => m[1]);

export class HotelSource {
  private readonly files: Record<string, string> = {};
  constructor(readonly root: string) {
    for (const f of walk(path.join(root, 'apps', 'hotel-api', 'src'))) this.files[f] = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
  }

  read(rel: string): string {
    return fs.readFileSync(path.join(this.root, rel), 'utf8').replace(/\r\n/g, '\n');
  }

  // `export const NAME = [ 'a', 'b' ] as const` anywhere in the file or in the hotel API.
  constArray(name: string, file?: string): string[] {
    const texts = file ? [this.read(file)] : Object.values(this.files);
    for (const t of texts) {
      const m = new RegExp(`export const ${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(t);
      if (m) return strings(m[1]);
    }
    throw new Error(`constant ${name} not found`);
  }

  private section(doc: string, from: string, to: string): string {
    const a = doc.indexOf(from);
    const b = doc.indexOf(to, a + from.length);
    if (a < 0 || b < 0) throw new Error(`section ${from} not found`);
    return doc.slice(a, b);
  }

  private rows(section: string): string[][] {
    return section
      .split('\n')
      .filter((l) => l.startsWith('|') && !/^\|[-\s|]+\|$/.test(l))
      .map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
  }

  // "METHOD /path" of every row of the write-open table, with its module and action.
  docOpen(): Record<string, { module: string; action: string }> {
    const doc = this.read('docs/contracts/mcp-keys.md');
    const out: Record<string, { module: string; action: string }> = {};
    for (const r of this.rows(this.section(doc, '### Write-open', '## Šta ključ nikad ne može')).slice(1)) {
      const route = /`([^`]+)`/.exec(r[2])![1];
      const [module, action] = [...r[3].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
      out[`${r[1]} ${route}`] = { module, action };
    }
    return out;
  }

  docRejected(): string[] {
    const doc = this.read('docs/contracts/mcp-keys.md');
    return this.rows(this.section(doc, '### Rejected', '### Read-ok'))
      .slice(1)
      .map((r) => `${r[0]} ${/`([^`]+)`/.exec(r[1])![1]}`);
  }

  docReadOk(): string[] {
    const doc = this.read('docs/contracts/mcp-keys.md');
    return this.rows(this.section(doc, '### Read-ok', '### Write-closed'))
      .slice(1)
      .flatMap((r) => [...r[0].matchAll(/`([^`]+)`/g)].map((m) => `GET ${m[1]}`));
  }

  // Every route of every controller, with whether it carries @AllowApiKey or @RejectApiKey and which fields it
  // refuses to a key. The decorators are the text between the verb decorator and the handler signature.
  controllerRoutes(): ControllerRoute[] {
    const out: ControllerRoute[] = [];
    for (const [file, text] of Object.entries(this.files)) {
      if (!file.endsWith('.controller.ts')) continue;
      const classes = text.split(/(?=@Controller\()/).slice(1);
      for (const chunk of classes) {
        const prefix = /^@Controller\(\s*(?:'([^']*)')?/.exec(chunk)?.[1] ?? '';
        const header = chunk.slice(0, chunk.indexOf('export class'));
        const verbs = [...chunk.matchAll(/@(Get|Post|Put|Patch|Delete)\(\s*(?:'([^']*)')?\s*\)/g)];
        verbs.forEach((v, i) => {
          const rest = chunk.slice(v.index! + v[0].length, verbs[i + 1]?.index ?? chunk.length);
          const sig = rest.search(/\n {2}(?:async )?[A-Za-z]\w*\(/);
          const decorators = sig < 0 ? rest : rest.slice(0, sig);
          const body = sig < 0 ? '' : rest.slice(sig);
          const call = /refuseKeyFields\(\s*req,\s*body,\s*(\[[^\]]*\]|[A-Z_]+)\s*\)/.exec(body);
          let closed: string[] = [];
          if (call) closed = call[1].startsWith('[') ? strings(call[1]) : this.constArray(call[1]);
          out.push({
            route: `${v[1].toUpperCase()} ${join(prefix, v[2] ?? '')}`,
            allow: decorators.includes('@AllowApiKey'),
            reject: header.includes('@RejectApiKey') || decorators.includes('@RejectApiKey'),
            closedFields: closed,
          });
        });
      }
    }
    return out;
  }

  // How many times @AllowApiKey is written as a decorator anywhere in the hotel API (not counting its definition).
  allowDecorators(): number {
    return Object.entries(this.files).reduce((n, [f, t]) => n + (f.endsWith('auth.guard.ts') ? 0 : (t.match(/^\s*@AllowApiKey\(\)/gm) ?? []).length), 0);
  }
}
