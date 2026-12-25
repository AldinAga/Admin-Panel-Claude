import { ZodFirstPartyTypeKind, ZodTypeAny, z } from 'zod';
import { HOTEL_TOOLS } from './hotel-tools';
import { POS_TOOLS } from './pos-tools';
import { TOOLS, shapeOf } from './tools';

// The dispatcher parses with a strict top level, but a nested z.object without .strict() silently drops an unknown
// key (a misspelt variantId on a price list item put the price on the product). This walks every tool schema, so a
// future tool with a loose nested object fails here.

type Def = { typeName?: string; unknownKeys?: string; innerType?: ZodTypeAny; schema?: ZodTypeAny; type?: ZodTypeAny; valueType?: ZodTypeAny; options?: ZodTypeAny[] | Map<string, ZodTypeAny>; items?: ZodTypeAny[]; left?: ZodTypeAny; right?: ZodTypeAny };

// Collects every ZodObject under `schema` as { path, mode }.
function objects(schema: ZodTypeAny, path: string, out: Array<{ path: string; mode?: string }>): void {
  const def = schema._def as Def;
  const K = ZodFirstPartyTypeKind;
  switch (def.typeName) {
    case K.ZodObject:
      out.push({ path, mode: def.unknownKeys });
      for (const [k, v] of Object.entries((schema as z.AnyZodObject).shape)) objects(v as ZodTypeAny, `${path}.${k}`, out);
      return;
    case K.ZodOptional:
    case K.ZodNullable:
    case K.ZodDefault:
    case K.ZodReadonly:
    case K.ZodCatch:
      return objects(def.innerType as ZodTypeAny, path, out);
    case K.ZodEffects:
      return objects(def.schema as ZodTypeAny, path, out);
    case K.ZodArray:
      return objects(def.type as ZodTypeAny, `${path}[]`, out);
    case K.ZodRecord:
      return objects(def.valueType as ZodTypeAny, `${path}{}`, out);
    case K.ZodTuple:
      (def.items ?? []).forEach((v, i) => objects(v, `${path}[${i}]`, out));
      return;
    case K.ZodUnion:
    case K.ZodDiscriminatedUnion:
      [...(def.options instanceof Map ? def.options.values() : (def.options ?? []))].forEach((v, i) => objects(v, `${path}|${i}`, out));
      return;
    case K.ZodIntersection:
      objects(def.left as ZodTypeAny, path, out);
      return objects(def.right as ZodTypeAny, path, out);
    case K.ZodLazy:
      throw new Error(`${path}: z.lazy cannot be checked here, extend the walker`);
    default:
  }
}

const nestedObjects = () => {
  const found: Array<{ path: string; mode?: string }> = [];
  for (const t of [...TOOLS, ...POS_TOOLS, ...HOTEL_TOOLS]) {
    for (const [k, v] of Object.entries(shapeOf(t))) objects(v, `${t.name}.${k}`, found);
  }
  return found;
};

describe('every nested object in every tool schema is strict', () => {
  it('the walker flags a loose nested object (it can fail)', () => {
    const out: Array<{ path: string; mode?: string }> = [];
    objects(z.object({ items: z.array(z.object({ a: z.string() })).optional() }), 'x', out);
    expect(out).toEqual([{ path: 'x', mode: 'strip' }, { path: 'x.items[]', mode: 'strip' }]);
  });

  it('finds the known nested objects (so an empty walk cannot pass)', () => {
    const paths = nestedObjects().map((o) => o.path);
    for (const p of ['upsert_pos_price_list.items[]', 'create_pos_modifier_group.modifiers[]', 'set_pos_product_ingredients.ingredients[]', 'create_pos_purchase_order.lines[]', 'create_payment.allocations[]', 'post_bank_line.allocations[]']) {
      expect(paths).toContain(p);
    }
  });

  // The only loose nested object: the content of a website block is free, only the hotel checks it (hotel-tools.ts BLOCK).
  const ALLOWED_LOOSE: Record<string, string> = { 'replace_hotel_site_blocks.blocks[]': 'blocks[]: sadržaj blokova sajta proverava hotel' };

  // Mutant check: removing .strict() from any of the six fixed objects (price list items, modifiers, ingredients,
  // purchase order lines, payment and bank line allocations) puts its path in this list and fails the test.
  it('has no nested ZodObject in strip or passthrough mode, except the listed one', () => {
    const loose = nestedObjects().filter((o) => o.mode !== 'strict');
    expect(loose.filter((o) => !(o.path in ALLOWED_LOOSE))).toEqual([]);
    expect(loose.map((o) => o.path)).toEqual(Object.keys(ALLOWED_LOOSE));
  });
});
