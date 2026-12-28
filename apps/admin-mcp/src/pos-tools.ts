import { z } from 'zod';
import { Spec, ToolDef, build, bool, int, s } from './tools';

// Tools that act on a restaurant's POS (cloud-api of Ugostiteljski POS) through that restaurant's OWN POS key
// (mk_..., see pos-upstreams.ts). Same declarative table as tools.ts, same classes:
//   read       GET routes. Run at once.
//   sensitive  EVERY change. The first call returns a preview and a confirm_token (or asks the human in a form),
//              exactly like the sensitive admin tools. The caller's own admin key must hold the sensitive scope.
//
// Only routes the POS marks @AllowApiKey exist here: menu (/catalog, not tax-profiles), stock (/inventory), areas,
// tables, roster, non-core modules, and employee edit or deactivation. Left out on purpose: anything that touches
// money (owner rule: MCP never charges, refunds, discounts a bill or closes a bill or a day: payments, discounts,
// refunds, shifts, fiscal). Money is READ ONLY here: payments, cash sessions, sales and fiscal reports have GET tools and no
// change tool. Also left out: what the POS refuses to a key anyway (see pos-contract.spec.ts): restaurant and
// legal-entity settings, devices, roles, PIN, creating employees, delivery, notifications, key routes, sync.
// Also left out: photo upload (multipart; set imageUrl instead) and QR tokens.

export const LIST_RESTAURANTS = 'list_pos_restaurants';

// Modules the POS refuses to switch off through a key (KEY_PROTECTED_MODULE_KEYS in tenant-module.controller.ts).
// Checked here too, so the request is never sent.
// Also every module a bill depends on (owner rule: MCP never touches money, and switching these off stops charging):
// payments, cash, receipts, orders, catalog and pos (the till itself). cash and receipts may not exist as module keys
// in every POS version; a key that does not exist is simply refused here too.
export const PROTECTED_MODULES = ['identity', 'tenancy', 'modules', 'subscription', 'fiscalization', 'audit', 'payments', 'cash', 'receipts', 'orders', 'catalog', 'pos'];

const uuid = (d: string) => z.string().uuid().describe(d);
const text = (d: string, max = 2000) => z.string().max(max).describe(d);
const num = (d: string) => z.number().finite().describe(d);
const minor = (d: string) => int(d, 0, Number.MAX_SAFE_INTEGER);
const order = (d = 'Display order.') => int(d, -1_000_000, 1_000_000);
const ACTIVE_ONLY = z.enum(['true', 'false']);
const TABLE_STATUS = z.enum(['available', 'occupied', 'reserved', 'cleaning', 'maintenance', 'closed']);
const REFUND = z.enum(['written_off', 'restocked']);
const ORDER_STATUS = z.enum(['draft', 'open', 'sent', 'in_progress', 'ready', 'served', 'closed', 'voided', 'cancelled']);
const ROSTER_STATUS = z.enum(['scheduled', 'fulfilled', 'no_show', 'cancelled']);
const strs = (d: string) => z.array(z.string().max(100)).max(50).describe(d);
const when = (d: string) => z.string().max(40).describe(`${d} (ISO 8601)`);

const MODIFIER = {
  name: s('Modifier name.', 200),
  priceDeltaMinor: int('Price change in minor units (para); may be negative.', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  isDefault: bool('Selected by default.'),
  displayOrder: order(),
};

const PRODUCT_COMMON = {
  categoryId: uuid('Category identifier.'),
  taxProfileId: uuid('Tax profile identifier (list_pos_tax_profiles).'),
  description: text('Description.'),
  isSoldByWeight: bool('Sold by weight.'),
  refundDisposition: REFUND.describe('What happens to the goods when a closed bill is refunded: written_off or restocked.'),
  kitchenStation: text('Kitchen station.', 200),
  preparationMinutes: minor('Preparation time in minutes.'),
  allergens: strs('Allergens.'),
  tags: strs('Tags.'),
  imageUrl: text('Image address.', 1000),
  displayOrder: order(),
  metadata: z.record(z.string(), z.unknown()).describe('Free-form data.'),
};

const INV_PRODUCT_COMMON = {
  sku: text('SKU.', 100),
  barcode: text('Barcode.', 100),
  category: text('Category label.', 200),
  description: text('Description.'),
  reorderLevel: num('Quantity at which to reorder.'),
  isPerishable: bool('Perishable.'),
  isTracked: bool('Stock is tracked.'),
};

const SUPPLIER_COMMON = { contactEmail: text('Contact e-mail.', 254), phone: text('Phone.', 50), address: text('Address.', 500) };

const p = (spec: Spec): Spec => ({ ...spec, pos: spec.pos ?? {} });
const read = (title: string, description: string, path: string, fields?: Spec['fields'], extra: Partial<Spec> = {}): Spec =>
  p({ title, description, cls: 'read', method: 'GET', path, fields, ...extra });
const change = (title: string, description: string, method: Spec['method'], path: string, extra: Partial<Spec> = {}): Spec =>
  p({ title, description, cls: 'sensitive', method, path, ...extra });

const SPECS: Record<string, Spec> = {
  // ---------------------------------------------------------------- restaurants (local, no POS call)
  [LIST_RESTAURANTS]: { title: 'List POS restaurants', description: 'Names of the restaurants this server can act on. Use a name as the restaurant parameter of every other POS tool. Shows nothing else about them.', cls: 'read', method: 'GET', path: '/', pos: { local: true } },

  // ---------------------------------------------------------------- menu: reads
  list_pos_categories: read('List menu categories', 'Menu categories of a restaurant (active only unless activeOnly=false).', '/catalog/categories', { activeOnly: ACTIVE_ONLY.describe('Only active ones, default true.') }),
  list_pos_products: read('List menu products', 'Menu products with prices and modifier groups, one page. Pass page to continue; meta.total says how many exist.', '/catalog/products', {
    categoryId: uuid('Only this category.'),
    activeOnly: ACTIVE_ONLY.describe('Only active ones, default true.'),
    page: int('Page, from 1.', 1, 100000),
    limit: int('Page size, 1 to 100, default 20.', 1, 100),
  }),
  get_pos_product: read('Get a menu product', 'One menu product with variants and modifier groups.', '/catalog/products/:id'),
  list_pos_modifier_groups: read('List modifier groups', 'Modifier groups with their modifiers.', '/catalog/modifier-groups'),
  list_pos_tax_profiles: read('List tax profiles', 'Tax profiles (read only; the POS does not let a key change them). Use the id as taxProfileId.', '/catalog/tax-profiles', { activeOnly: ACTIVE_ONLY.describe('Only active ones, default true.') }),

  // ---------------------------------------------------------------- menu: changes
  create_pos_category: change('Create a menu category', 'Creates a menu category.', 'POST', '/catalog/categories', {
    fields: { code: s('Unique code.', 100), name: s('Name.', 200), parentId: uuid('Parent category.'), description: text('Description.'), displayOrder: order(), color: text('Color.', 50), icon: text('Icon.', 100), imageUrl: text('Image address.', 1000) },
    required: ['code', 'name'],
  }),
  update_pos_category: change('Update a menu category', 'Changes the given fields of a category; isActive=false hides it.', 'PATCH', '/catalog/categories/:id', {
    fields: { name: s('Name.', 200), parentId: uuid('Parent category.'), description: text('Description.'), displayOrder: order(), color: text('Color.', 50), icon: text('Icon.', 100), imageUrl: text('Image address.', 1000), isActive: bool('Active.') },
  }),
  deactivate_pos_category: change('Deactivate a menu category', 'Hides a category (soft delete).', 'POST', '/catalog/categories/:id/deactivate'),
  delete_pos_category: change('Delete a menu category', 'Permanently deletes a category; its products stay but lose the category.', 'DELETE', '/catalog/categories/:id'),
  create_pos_product: change('Create a menu product', 'Creates a menu product. basePriceMinor is the price in minor units (para): 350 RSD is 35000.', 'POST', '/catalog/products', {
    fields: { name: s('Name.', 200), basePriceMinor: minor('Price in minor units (para).'), ...PRODUCT_COMMON, sku: text('SKU.', 100), barcode: text('Barcode.', 100), currency: text('Currency, default RSD.', 3) },
    required: ['name', 'basePriceMinor'],
  }),
  update_pos_product: change('Update a menu product or its price', 'Changes the given fields of a product, including the price (basePriceMinor, minor units) and isActive.', 'PUT', '/catalog/products/:id', {
    fields: { name: s('Name.', 200), basePriceMinor: minor('Price in minor units (para).'), ...PRODUCT_COMMON, isActive: bool('Active.') },
    before: '/catalog/products/:id',
  }),
  delete_pos_product: change('Delete a menu product', 'Permanently deletes a product. To only hide it use update_pos_product with isActive=false.', 'DELETE', '/catalog/products/:id', { before: '/catalog/products/:id' }),
  add_pos_product_variant: change('Add a product variant', 'Adds a variant (for example a size) to a product.', 'POST', '/catalog/products/:id/variants', {
    fields: { name: s('Variant name.', 200), sku: text('SKU.', 100), priceDeltaMinor: MODIFIER.priceDeltaMinor, isDefault: bool('Default variant.'), displayOrder: order() },
    required: ['name'],
  }),
  create_pos_modifier_group: change('Create a modifier group', 'Creates a modifier group, optionally with its modifiers. maxSelect null means no upper limit.', 'POST', '/catalog/modifier-groups', {
    fields: {
      code: s('Unique code.', 100),
      name: s('Name.', 200),
      minSelect: minor('Minimum choices.'),
      maxSelect: minor('Maximum choices.').nullable(),
      isRequired: bool('A choice is required.'),
      modifiers: z.array(z.object(MODIFIER).partial({ priceDeltaMinor: true, isDefault: true, displayOrder: true }).strict()).max(100).describe('Modifiers: name, priceDeltaMinor, isDefault, displayOrder.'),
    },
    required: ['code', 'name'],
  }),
  update_pos_modifier_group: change('Update a modifier group', 'Changes the given fields of a modifier group.', 'PATCH', '/catalog/modifier-groups/:id', {
    fields: { code: s('Code.', 100), name: s('Name.', 200), minSelect: minor('Minimum choices.'), maxSelect: minor('Maximum choices.').nullable(), isRequired: bool('A choice is required.'), displayOrder: order(), isActive: bool('Active.') },
  }),
  delete_pos_modifier_group: change('Delete a modifier group', 'Permanently deletes a modifier group; past orders keep their own copy.', 'DELETE', '/catalog/modifier-groups/:id'),
  add_pos_modifier: change('Add a modifier', 'Adds a modifier to an existing group.', 'POST', '/catalog/modifier-groups/:id/modifiers', {
    fields: MODIFIER,
    required: ['name'],
  }),
  update_pos_modifier: change('Update a modifier', 'Changes the given fields of a modifier, including its extra price.', 'PATCH', '/catalog/modifiers/:id', {
    fields: { ...MODIFIER, name: s('Name.', 200), isActive: bool('Active.') },
  }),
  delete_pos_modifier: change('Delete a modifier', 'Permanently deletes a modifier; past orders keep their own copy.', 'DELETE', '/catalog/modifiers/:id'),
  assign_pos_modifier_group: change('Assign a modifier group to a product', 'Links a modifier group to a product.', 'POST', '/catalog/products/:id/modifier-groups/:groupId', {
    fields: { displayOrder: order('Position of the group on the product.') },
    query: ['displayOrder'],
  }),
  unassign_pos_modifier_group: change('Unassign a modifier group from a product', 'Removes the link between a modifier group and a product.', 'DELETE', '/catalog/products/:id/modifier-groups/:groupId'),
  upsert_pos_price_list: change('Create or update a price list', 'Creates or updates a price list by code, with per-product prices in minor units (para).', 'POST', '/catalog/price-lists', {
    fields: {
      code: s('Unique code.', 100),
      name: s('Name.', 200),
      locationId: uuid('Location.'),
      scope: text('Scope.', 100),
      currency: text('Currency, default RSD.', 3),
      items: z.array(z.object({ productId: uuid('Product.'), variantId: uuid('Variant.').optional(), priceMinor: minor('Price in minor units.') }).strict()).max(2000).describe('Prices: productId, optional variantId, priceMinor.'),
    },
    required: ['code', 'name'],
  }),

  // ---------------------------------------------------------------- stock: reads
  list_pos_units: read('List units of measure', 'Units of measure.', '/inventory/units-of-measure', { activeOnly: ACTIVE_ONLY.describe('Only active ones.') }),
  get_pos_unit: read('Get a unit of measure', 'One unit of measure.', '/inventory/units-of-measure/:id'),
  list_pos_warehouses: read('List warehouses', 'Warehouses.', '/inventory/warehouses'),
  get_pos_warehouse: read('Get a warehouse', 'One warehouse.', '/inventory/warehouses/:id'),
  list_pos_suppliers: read('List suppliers', 'Suppliers (needs the procurement module).', '/inventory/suppliers'),
  get_pos_supplier: read('Get a supplier', 'One supplier (needs the procurement module).', '/inventory/suppliers/:id'),
  list_pos_inventory_products: read('List stock items', 'Stock items (ingredients and goods), one page.', '/inventory/products', {
    category: text('Only this category label.', 200),
    activeOnly: ACTIVE_ONLY.describe('Only active ones.'),
    page: int('Page, from 1.', 1, 100000),
    limit: int('Page size, 1 to 100.', 1, 100),
  }),
  get_pos_inventory_product: read('Get a stock item', 'One stock item.', '/inventory/products/:id'),
  list_pos_stock_levels: read('Stock levels', 'Quantities on hand per item and warehouse.', '/inventory/stock-levels', {
    warehouseId: uuid('Only this warehouse.'),
    category: text('Only this category label.', 200),
    activeOnly: ACTIVE_ONLY.describe('Only active items.'),
  }),
  list_pos_stock_movements: read('Stock movements', 'Stock movements, newest first.', '/inventory/movements', {
    inventoryProductId: uuid('Only this item.'),
    warehouseId: uuid('Only this warehouse.'),
    type: text('Movement type.', 50),
  }),
  get_pos_reorder_report: read('Reorder report', 'Items at or under their reorder level.', '/inventory/reorder-report', { warehouseId: uuid('Only this warehouse.') }),
  list_pos_purchase_orders: read('List purchase orders', 'Purchase orders (needs the procurement module).', '/inventory/purchase-orders', { status: text('Only this status.', 30), supplierId: uuid('Only this supplier.') }),
  get_pos_purchase_order: read('Get a purchase order', 'One purchase order with its lines.', '/inventory/purchase-orders/:id'),
  list_pos_stock_receipts: read('List stock receipts', 'Stock receipts (needs the procurement module).', '/inventory/stock-receipts', { status: text('Only this status.', 30) }),
  list_pos_stock_counts: read('List stock counts', 'Stock counts (inventory taking).', '/inventory/stock-counts', { warehouseId: uuid('Only this warehouse.'), status: text('Only this status.', 30) }),
  get_pos_stock_count: read('Get a stock count', 'One stock count with its lines.', '/inventory/stock-counts/:id'),

  // ---------------------------------------------------------------- stock: changes
  create_pos_unit: change('Create a unit of measure', 'Creates a unit of measure.', 'POST', '/inventory/units-of-measure', {
    fields: { code: s('Unique code.', 50), name: s('Name.', 100), abbreviation: s('Abbreviation.', 20), type: text('weight, volume, count, length or other.', 20), baseUnitId: uuid('Base unit.'), conversionFactorToBase: num('How many base units one of this unit is.'), isBaseUnit: bool('This is a base unit.') },
    required: ['code', 'name', 'abbreviation'],
  }),
  update_pos_unit: change('Update a unit of measure', 'Changes the given fields of a unit.', 'PATCH', '/inventory/units-of-measure/:id', {
    fields: { name: s('Name.', 100), abbreviation: s('Abbreviation.', 20), conversionFactorToBase: num('How many base units one of this unit is.'), isBaseUnit: bool('This is a base unit.'), isActive: bool('Active.') },
  }),
  delete_pos_unit: change('Delete a unit of measure', 'Permanently deletes a unit of measure.', 'DELETE', '/inventory/units-of-measure/:id'),
  create_pos_warehouse: change('Create a warehouse', 'Creates a warehouse.', 'POST', '/inventory/warehouses', {
    fields: { name: s('Name.', 200), code: s('Unique code.', 50), locationId: uuid('Location.'), isActive: bool('Active.') },
    required: ['name', 'code'],
  }),
  update_pos_warehouse: change('Update a warehouse', 'Changes the given fields of a warehouse.', 'PATCH', '/inventory/warehouses/:id', {
    fields: { name: s('Name.', 200), code: s('Code.', 50), locationId: uuid('Location.'), isActive: bool('Active.') },
  }),
  set_pos_default_warehouse: change('Set the default warehouse', 'Makes a warehouse the default one of its location.', 'PUT', '/inventory/warehouses/:id/default'),
  delete_pos_warehouse: change('Delete a warehouse', 'Permanently deletes a warehouse.', 'DELETE', '/inventory/warehouses/:id'),
  create_pos_supplier: change('Create a supplier', 'Creates a supplier (needs the procurement module).', 'POST', '/inventory/suppliers', {
    fields: { name: s('Name.', 200), code: s('Unique code.', 50), ...SUPPLIER_COMMON },
    required: ['name', 'code'],
  }),
  update_pos_supplier: change('Update a supplier', 'Changes the given fields of a supplier.', 'PATCH', '/inventory/suppliers/:id', {
    fields: { name: s('Name.', 200), code: s('Code.', 50), ...SUPPLIER_COMMON },
  }),
  delete_pos_supplier: change('Delete a supplier', 'Permanently deletes a supplier.', 'DELETE', '/inventory/suppliers/:id'),
  create_pos_inventory_product: change('Create a stock item', 'Creates a stock item. Prices are in minor units (para).', 'POST', '/inventory/products', {
    fields: {
      name: s('Name.', 200),
      unitOfMeasureId: uuid('Unit of measure (list_pos_units).'),
      purchasePriceMinor: minor('Purchase price in minor units.'),
      defaultCostMinor: minor('Default cost in minor units.'),
      isActive: bool('Active.'),
      ...INV_PRODUCT_COMMON,
    },
    required: ['name', 'unitOfMeasureId', 'purchasePriceMinor', 'defaultCostMinor'],
  }),
  update_pos_inventory_product: change('Update a stock item', 'Changes the given fields of a stock item, including prices (minor units).', 'PATCH', '/inventory/products/:id', {
    fields: {
      name: s('Name.', 200),
      unitOfMeasureId: uuid('Unit of measure.'),
      purchasePriceMinor: minor('Purchase price in minor units.'),
      defaultCostMinor: minor('Default cost in minor units.'),
      isActive: bool('Active.'),
      ...INV_PRODUCT_COMMON,
    },
    before: '/inventory/products/:id',
  }),
  delete_pos_inventory_product: change('Delete a stock item', 'Permanently deletes a stock item.', 'DELETE', '/inventory/products/:id', { before: '/inventory/products/:id' }),
  set_pos_opening_balance: change('Set an opening balance', 'Sets the starting quantity of an item in a warehouse.', 'POST', '/inventory/products/:id/opening-balance', {
    fields: { warehouseId: uuid('Warehouse.'), quantityOnHand: num('Quantity on hand.'), costMinor: minor('Unit cost in minor units.') },
    required: ['warehouseId', 'quantityOnHand'],
    before: '/inventory/products/:id',
  }),
  record_pos_adjustment: change('Record a stock adjustment', 'Adds or removes stock. quantityDelta is signed (negative removes).', 'POST', '/inventory/movements/adjustment', {
    fields: { inventoryProductId: uuid('Stock item.'), warehouseId: uuid('Warehouse.'), quantityDelta: num('Signed quantity change.'), reason: s('Why.', 500) },
    required: ['inventoryProductId', 'warehouseId', 'quantityDelta', 'reason'],
  }),
  record_pos_wastage: change('Record wastage', 'Writes off spoiled or wasted stock.', 'POST', '/inventory/movements/wastage', {
    fields: { inventoryProductId: uuid('Stock item.'), warehouseId: uuid('Warehouse.'), quantityWasted: num('Quantity wasted (positive).'), reason: s('Why.', 500) },
    required: ['inventoryProductId', 'warehouseId', 'quantityWasted', 'reason'],
  }),
  record_pos_transfer: change('Transfer stock between warehouses', 'Moves a quantity of an item from one warehouse to another.', 'POST', '/inventory/movements/transfer', {
    fields: { inventoryProductId: uuid('Stock item.'), quantity: num('Quantity (positive).'), fromWarehouseId: uuid('From warehouse.'), toWarehouseId: uuid('To warehouse.') },
    required: ['inventoryProductId', 'quantity', 'fromWarehouseId', 'toWarehouseId'],
  }),
  set_pos_product_ingredients: change('Set the recipe of a menu product', 'Replaces the ingredient list of a menu product (the :id is the menu product).', 'PUT', '/inventory/products/:id/ingredients', {
    fields: { ingredients: z.array(z.object({ ingredientId: uuid('Stock item.'), quantity: num('Quantity per portion.') }).strict()).max(200).describe('Ingredients: ingredientId (stock item) and quantity per portion.') },
    required: ['ingredients'],
    before: '/catalog/products/:id',
  }),
  create_pos_purchase_order: change('Create a purchase order', 'Creates a purchase order (needs the procurement module). Costs are in minor units.', 'POST', '/inventory/purchase-orders', {
    fields: {
      supplierId: uuid('Supplier.'),
      warehouseId: uuid('Delivery warehouse.'),
      expectedDeliveryDate: when('Expected delivery'),
      note: text('Note.'),
      lines: z.array(z.object({ inventoryProductId: uuid('Stock item.'), quantity: num('Quantity.'), unitCostMinor: minor('Unit cost in minor units.') }).strict()).min(1).max(200).describe('Lines: inventoryProductId, quantity, unitCostMinor.'),
    },
    required: ['lines'],
  }),
  update_pos_purchase_order: change('Update a purchase order', 'Changes a draft purchase order.', 'PATCH', '/inventory/purchase-orders/:id', {
    fields: { supplierId: uuid('Supplier.'), warehouseId: uuid('Warehouse.'), expectedDeliveryDate: when('Expected delivery'), note: text('Note.') },
    before: '/inventory/purchase-orders/:id',
  }),
  delete_pos_purchase_order: change('Delete a purchase order', 'Permanently deletes a purchase order.', 'DELETE', '/inventory/purchase-orders/:id', { before: '/inventory/purchase-orders/:id' }),
  submit_pos_purchase_order: change('Submit a purchase order', 'Sends a draft purchase order to the supplier.', 'PATCH', '/inventory/purchase-orders/:id/submit', { before: '/inventory/purchase-orders/:id' }),
  receive_pos_purchase_order: change('Receive goods of a purchase order', 'Books goods into a warehouse. receivedByLine maps a purchase order line id to the quantity received.', 'PATCH', '/inventory/purchase-orders/:id/receive', {
    fields: { warehouseId: uuid('Receiving warehouse.'), receivedByLine: z.record(z.string(), z.number().min(0)).describe('Quantity received by purchase order line id.') },
    required: ['warehouseId', 'receivedByLine'],
    before: '/inventory/purchase-orders/:id',
  }),
  cancel_pos_purchase_order: change('Cancel a purchase order', 'Cancels a purchase order.', 'PATCH', '/inventory/purchase-orders/:id/cancel', { before: '/inventory/purchase-orders/:id' }),
  create_pos_stock_receipt: change('Create a stock receipt', 'Creates a stock receipt (needs the procurement module). totalMinor is in minor units.', 'POST', '/inventory/stock-receipts', {
    fields: { warehouseId: uuid('Warehouse.'), totalMinor: minor('Total in minor units.'), purchaseOrderId: uuid('Purchase order.'), supplierId: uuid('Supplier.') },
    required: ['warehouseId', 'totalMinor'],
  }),
  post_pos_stock_receipt: change('Post a stock receipt', 'Books a stock receipt into stock.', 'PATCH', '/inventory/stock-receipts/:id/post'),
  create_pos_stock_count: change('Start a stock count', 'Creates a stock count for a warehouse.', 'POST', '/inventory/stock-counts', {
    fields: { warehouseId: uuid('Warehouse.'), note: text('Note.') },
    required: ['warehouseId'],
  }),
  start_pos_stock_count: change('Open a stock count for counting', 'Moves a stock count to the counting state.', 'PATCH', '/inventory/stock-counts/:id/start'),
  set_pos_stock_count_line: change('Enter a counted quantity', 'Sets the physically counted quantity of one item in a stock count.', 'PATCH', '/inventory/stock-counts/:id/set-line', {
    fields: { inventoryProductId: uuid('Stock item.'), countedQuantity: z.number().min(0).max(999_999_999_999).describe('Counted quantity.'), note: text('Note.') },
    required: ['inventoryProductId', 'countedQuantity'],
  }),
  complete_pos_stock_count: change('Complete a stock count', 'Closes the counting; differences are calculated.', 'PATCH', '/inventory/stock-counts/:id/complete'),
  post_pos_stock_count: change('Post a stock count', 'Books the count differences into stock.', 'PATCH', '/inventory/stock-counts/:id/post'),

  // ---------------------------------------------------------------- areas, tables
  list_pos_locations: read('List locations', 'Locations of the restaurant (ids for areas, warehouses and the roster).', '/locations'),
  get_pos_location: read('Get a location', 'One location of the restaurant.', '/locations/:id'),
  list_pos_areas: read('List areas', 'Areas (rooms, zones), optionally of one location.', '/areas', { locationId: uuid('Only this location.') }),
  get_pos_area: read('Get an area', 'One area.', '/areas/:id'),
  get_pos_table: read('Get a table', 'One table.', '/tables/:id'),
  list_pos_tables: read('List tables', 'Tables of one area.', '/tables', { areaId: uuid('The area.'), activeOnly: ACTIVE_ONLY.describe('Only active tables.') }, { required: ['areaId'] }),
  create_pos_area: change('Create an area', 'Creates an area (room, zone) in a location.', 'POST', '/areas', {
    fields: { locationId: uuid('Location.'), name: s('Name.', 200), code: s('Unique code.', 50), type: text('Type.', 50), displayOrder: order(), settings: z.record(z.string(), z.unknown()).describe('Free-form settings.') },
    required: ['locationId', 'name', 'code'],
  }),
  update_pos_area: change('Update an area', 'Changes the given fields of an area.', 'PUT', '/areas/:id', {
    fields: { name: s('Name.', 200), code: s('Code.', 50), type: text('Type.', 50), displayOrder: order(), settings: z.record(z.string(), z.unknown()).describe('Free-form settings.'), isActive: bool('Active.') },
    before: '/areas/:id',
  }),
  delete_pos_area: change('Delete an area', 'Deactivates an area.', 'DELETE', '/areas/:id', { before: '/areas/:id' }),
  create_pos_table: change('Create a table', 'Creates a table in an area.', 'POST', '/tables', {
    fields: { areaId: uuid('Area.'), number: int('Table number, from 1.', 1, 100000), name: text('Name.', 100), capacity: int('Seats, from 1.', 1, 1000), status: TABLE_STATUS.describe('Initial status, default available.'), position: z.record(z.string(), z.unknown()).describe('Position on the floor plan.'), settings: z.record(z.string(), z.unknown()).describe('Free-form settings.') },
    required: ['areaId', 'number'],
  }),
  update_pos_table: change('Update a table', 'Changes the given fields of a table.', 'PUT', '/tables/:id', {
    fields: { number: int('Table number, from 1.', 1, 100000), name: text('Name.', 100), capacity: int('Seats, from 1.', 1, 1000), position: z.record(z.string(), z.unknown()).describe('Position on the floor plan.'), settings: z.record(z.string(), z.unknown()).describe('Free-form settings.'), isActive: bool('Active.') },
    before: '/tables/:id',
  }),
  set_pos_table_status: change('Set the status of a table', 'Sets a table to available, occupied, reserved, cleaning, maintenance or closed.', 'PUT', '/tables/:id/status', {
    fields: { status: TABLE_STATUS.describe('New status.') },
    required: ['status'],
    before: '/tables/:id',
  }),
  delete_pos_table: change('Delete a table', 'Deactivates a table.', 'DELETE', '/tables/:id', { before: '/tables/:id' }),

  // ---------------------------------------------------------------- roster
  list_pos_roster: read('List the roster', 'Scheduled shifts, one page.', '/roster', {
    locationId: uuid('Only this location.'),
    employeeId: uuid('Only this employee.'),
    status: ROSTER_STATUS.describe('Only this status.'),
    from: when('From'),
    to: when('To'),
    page: int('Page, from 1.', 1, 100000),
    pageSize: int('Page size, 1 to 100.', 1, 100),
  }),
  create_pos_roster_entry: change('Schedule a shift', 'Adds an employee to the roster.', 'POST', '/roster', {
    fields: { locationId: uuid('Location.'), employeeId: uuid('Employee.'), roleId: uuid('Role for the shift.'), scheduledStart: when('Shift start'), scheduledEnd: when('Shift end'), note: text('Note.') },
    required: ['locationId', 'employeeId', 'scheduledStart', 'scheduledEnd'],
  }),
  delete_pos_roster_entry: change('Cancel a scheduled shift', 'Cancels a roster entry.', 'DELETE', '/roster/:id'),

  // ---------------------------------------------------------------- orders (read only)
  list_pos_orders: read('List orders', 'Orders of one location, one page.', '/orders', {
    locationId: uuid('The location (required).'),
    status: ORDER_STATUS.describe('Only this status.'),
    tableId: uuid('Only this table.'),
    businessDate: z.string().max(10).describe('Business date, YYYY-MM-DD.'),
    limit: int('Page size, 1 to 100, default 100.', 1, 100),
    offset: int('Skip this many.', 0, 1_000_000),
  }, { required: ['locationId'] }),
  get_pos_order: read('Get an order', 'One order with its items.', '/orders/:id'),
  get_pos_order_item_balances: read('Item balances of an order', 'Per line of an order: line total, what split bills already took and what remains, in minor units (para). Read only.', '/orders/:id/item-balances'),

  // ---------------------------------------------------------------- kitchen display and guest calls (read only)
  list_pos_kds_stations: read('List kitchen stations', 'Kitchen stations of a location.', '/kds/stations', { locationId: uuid('The location.'), includeInactive: ACTIVE_ONLY.describe('true to include inactive stations.') }, { required: ['locationId'] }),
  get_pos_kds_board: read('Kitchen board', 'The board of one kitchen station for a business date. Read only: nothing is bumped.', '/kds/board', {
    locationId: uuid('The location.'),
    stationId: uuid('The station.'),
    businessDate: z.string().max(10).describe('Business date, YYYY-MM-DD.'),
  }, { required: ['locationId'] }),
  get_pos_kds_expo: read('Expo view', 'What is ready to leave the kitchen, for one location.', '/kds/expo', {
    locationId: uuid('The location.'),
    businessDate: z.string().max(10).describe('Business date, YYYY-MM-DD.'),
    orderId: uuid('Only this order.'),
  }, { required: ['locationId'] }),
  list_pos_kds_items: read('Kitchen line items', 'Kitchen line items with their status, one page.', '/kds/items', {
    locationId: uuid('The location.'),
    status: text('Only this status.', 40),
    kitchenStation: text('Only this station name.', 200),
    orderId: uuid('Only this order.'),
    limit: int('Page size.', 1, 200),
    offset: int('Skip this many.', 0, 1_000_000),
  }, { required: ['locationId'] }),
  list_pos_guest_requests: read('List guest calls', 'Calls from guests at the table (QR) that wait for staff. Read only.', '/guest-requests'),

  // ---------------------------------------------------------------- money, READ ONLY (owner rule: MCP never changes money)
  list_pos_payment_methods: read('List payment methods', 'Payment methods of the restaurant. Read only.', '/payments/methods', { activeOnly: ACTIVE_ONLY.describe('Only active methods.') }),
  list_pos_payments: read('List payments', 'Payments taken, one page. The model receives amounts. Read only.', '/payments', {
    locationId: uuid('Only this location.'),
    orderId: uuid('Only this order.'),
    status: text('Only this status.', 40),
    page: int('Page, from 1.', 1, 100000),
    pageSize: int('Page size.', 1, 200),
  }),
  get_pos_payment: read('Get a payment', 'One payment. Read only.', '/payments/:id'),
  list_pos_cash_sessions: read('List cash sessions', 'Cash drawer sessions, one page. Read only.', '/payments/cash-sessions', {
    locationId: uuid('Only this location.'),
    status: text('Only this status.', 40),
    page: int('Page, from 1.', 1, 100000),
    pageSize: int('Page size.', 1, 200),
  }),
  list_pos_cash_movements: read('Cash movements of a session', 'Cash in and out of one drawer session, one page. Read only.', '/payments/cash-sessions/:id/movements', {
    page: int('Page, from 1.', 1, 100000),
    pageSize: int('Page size.', 1, 200),
  }),
  get_pos_cash_session_summary: read('Cash session summary', 'Totals of one drawer session. Read only.', '/payments/cash-sessions/:id/summary'),
  get_pos_sales_daily: read('Daily sales', 'Sales per day for a location, in minor units (para). Read only.', '/analytics/sales/daily', { locationId: uuid('The location.'), from: when('From'), to: when('To') }, { required: ['locationId'] }),
  get_pos_sales_by_item: read('Sales by item', 'Sales per menu item for a location. Read only.', '/analytics/sales/by-item', { locationId: uuid('The location.'), from: when('From'), to: when('To') }, { required: ['locationId'] }),
  get_pos_sales_by_employee: read('Sales by employee', 'Sales per employee for a location. Read only.', '/analytics/sales/by-employee', { locationId: uuid('The location.'), from: when('From'), to: when('To') }, { required: ['locationId'] }),
  get_pos_margin_by_item: read('Margin by item', 'Margin per menu item for a location. Read only.', '/analytics/margin-by-item', { locationId: uuid('The location.'), from: when('From'), to: when('To') }, { required: ['locationId'] }),
  get_pos_payments_by_method: read('Payments by method', 'Payments grouped by method for a period. Read only.', '/analytics/payments/by-method', { from: when('From'), to: when('To'), employeeId: uuid('Only this employee.') }, { required: ['from', 'to'] }),
  get_pos_fiscal_summary: read('Fiscal summary', 'Fiscal documents summary for a location and period. Read only.', '/analytics/fiscal/summary', { locationId: uuid('The location.'), from: when('From'), to: when('To') }, { required: ['locationId', 'from', 'to'] }),
  get_pos_kds_performance: read('Kitchen performance', 'Preparation times per station for a location and period.', '/analytics/kds/performance', { locationId: uuid('The location.'), from: when('From'), to: when('To'), stationId: uuid('Only this station.') }, { required: ['locationId', 'from', 'to'] }),

  // ---------------------------------------------------------------- licence state (read only)
  get_pos_licence_status: read('Licence state of the POS', 'State of the restaurant licence as the POS sees it: state, reason when expired, period end, grace end, modules, limits and usage. Not money.', '/licence/status'),

  // ---------------------------------------------------------------- employees, modules
  list_pos_employees: read('List employees', 'Employees (no PINs or hashes).', '/employees', { activeOnly: ACTIVE_ONLY.describe('Only active ones.') }),
  get_pos_employee: read('Get an employee', 'One employee.', '/employees/:id'),
  update_pos_employee: change('Update an employee', 'Changes name, phone, location or deactivates (isActive=false). Never an owner, never the e-mail, never a reactivation: the POS refuses those to a key.', 'PUT', '/employees/:id', {
    fields: { firstName: s('First name.', 100), lastName: s('Last name.', 100), phone: text('Phone.', 50), isActive: z.literal(false).describe('Only false (deactivate).'), locationId: uuid('Location.') },
    before: '/employees/:id',
  }),
  delete_pos_employee: change('Deactivate an employee', 'Deactivates an employee (same as isActive=false). Never an owner.', 'DELETE', '/employees/:id', { before: '/employees/:id' }),
  list_pos_employee_roles: read('List the roles of an employee', 'Roles assigned to one employee (read only; a key cannot change roles).', '/employees/:id/roles'),
  list_pos_modules: read('List modules', 'State of every module of the restaurant.', '/modules'),
  list_pos_module_audit: read('Audit trail of a module', 'When one module was switched on or off, newest first (the reason and the change, not the person or the address).', '/modules/:moduleKey/audit', {
    limit: int('Page size, 1 to 200, default 50.', 1, 200),
    offset: int('Skip this many.', 0, 1_000_000),
  }, { strip: ['ipAddress', 'userAgent', 'actorId', 'setBy'] }),
  set_pos_module: change('Switch a module on or off', `Switches a non-core module off or on for the restaurant. Refused for ${PROTECTED_MODULES.join(', ')}.`, 'PATCH', '/modules/:moduleKey', {
    fields: { enabled: bool('true to enable, false to disable.'), reason: text('Why.', 500) },
    required: ['enabled'],
    pos: { denyValues: { moduleKey: PROTECTED_MODULES } },
  }),
};

export const POS_TOOLS: ToolDef[] = Object.entries(SPECS).map(([name, spec]) => build(name, spec));

export const posToolByName = (name: string): ToolDef | undefined => POS_TOOLS.find((t) => t.name === name);
