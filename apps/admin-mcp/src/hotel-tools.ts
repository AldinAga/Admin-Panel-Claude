import { z } from 'zod';
import { Spec, ToolDef, build, bool, int, s } from './tools';

// Tools that act on a hotel (hotel-api of the Hotelski sistem) through that hotel's OWN automation key (mk_..., see
// hotel-upstreams.ts). Same declarative table as tools.ts and pos-tools.ts, same classes:
//   read       GET routes. Run at once.
//   sensitive  EVERY change. The first call returns a preview and a confirm_token (or asks the human in a form),
//              exactly like the sensitive admin tools. The caller's own admin key must hold the sensitive scope AND
//              belong to an operator with the owner role (see Dispatcher.requireScope).
//
// Only routes the hotel marks @AllowApiKey exist here (docs/contracts/mcp-keys.md of the hotel repository, "Write-open /
// talas 1"): units and unit types, cleanliness, rate plans and their prices per day, booking and cancelling a
// reservation, assigning a unit to an expected stay, a guest's basic data, and the draft of the website. Left out on
// purpose, because the hotel refuses a key (hotel-contract.spec.ts holds the list): the e-mail of a guest, the board of
// a rate plan, the company and the guarantee of a booking, payments and the folio, refunds, check-in and check-out,
// moving a stay to another unit or changing its dates, closing
// the business day, publishing, deleting or rolling back the website, its settings and domain, the gallery, blocks of
// a unit, iCal, hub, POS devices, cleaner links, users, licence and keys.

export const LIST_HOTELS = 'list_hotels';

const uuid = (d: string) => z.string().uuid().describe(d);
const text = (d: string, max = 200) => z.string().max(max).describe(d);
const day = (d: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe(`${d} (YYYY-MM-DD)`);
const ACTIVE = bool('Active. false takes it out of service.');

// {sr, en?}: Serbian is required, English optional. The hotel refuses any other language key.
const localized = (d: string, max = 2000) => z.object({ sr: s('Serbian text.', max), en: z.string().max(max).optional().describe('English text.') }).strict().describe(d);
const optLocalized = (d: string) => z.object({ sr: z.string().max(2000).optional(), en: z.string().max(2000).optional() }).strict().nullable().describe(d);

const BOARDS = z.enum(['RO', 'BB', 'HB', 'FB']);
const CLEANLINESS = z.enum(['clean', 'dirty', 'inspected']);
const SOURCES = z.enum(['front_desk', 'phone', 'website', 'widget', 'api', 'ota']);
const STATUSES = z.enum(['requested', 'confirmed', 'cancelled', 'no_show']);
const SCOPE_KIND = z.enum(['unit_type', 'unit']);
export const BLOCK_KINDS = ['hero', 'story', 'rooms', 'gallery', 'restaurant', 'offers', 'testimonials', 'location', 'faq', 'text'] as const;

// A website block: the hotel checks the rest of it with its own parser (title, text and so on by kind).
const BLOCK = z
  .object({ id: z.string().uuid().optional().describe('Keep the id of an existing block; leave out for a new one.'), kind: z.enum(BLOCK_KINDS), hidden: bool('Hidden on the public site.') })
  .passthrough();

const HOLDER = z
  .object({
    firstName: s('First name.', 100),
    lastName: s('Last name.', 100),
    email: z.string().max(254).optional().describe('E-mail of the holder.'),
    phone: z.string().max(50).optional(),
    language: z.string().regex(/^[a-z]{2}$/).optional().describe('Two lowercase letters, for example sr or en.'),
  })
  .strict();

const STAY = z
  .object({
    unitTypeId: uuid('Unit type to book. Give this or unitId.').optional(),
    unitId: uuid('A specific unit. Give this or unitTypeId.').optional(),
    arrival: day('Arrival'),
    departure: day('Departure, after the arrival'),
    adults: int('Adults, 1 to 50.', 1, 50),
    children: int('Children, 0 to 50, default 0.', 0, 50).optional(),
    ratePlanId: uuid('Rate plan (list_hotel_rate_plans).'),
  })
  .strict();

const UNIT_TYPE = {
  code: s('Short unique code, up to 20 characters.', 20),
  name: localized('Name: sr and optionally en.', 200),
  capacity: int('Guests the type sleeps, 1 to 50.', 1, 50),
  beds: z.string().max(200).nullable().describe('Beds, free text; null clears it.'),
  description: optLocalized('Description: sr and en, both optional; null clears it.'),
};

const UNIT = {
  name: s('Unit name or number, up to 100 characters.', 100),
  unitTypeId: uuid('Unit type; null for a unit without a type.').nullable(),
  address: z.string().max(200).nullable().describe('Address; null clears it.'),
  municipality: z.string().max(200).nullable().describe('Municipality; null clears it.'),
  eturistaObjectId: z.string().max(100).nullable().describe('eTurista object number; null clears it.'),
};

const RATE_PLAN = {
  code: s('Short unique code, up to 20 characters.', 20),
  name: localized('Name: sr and optionally en.', 200),
  cancellationPolicy: z.record(z.string(), z.unknown()).nullable().describe('Cancellation policy as an object; null clears it.'),
  discount7Pct: int('Discount in whole percent for stays of 7 nights or more, 0 to 100.', 0, 100),
  discount30Pct: int('Discount in whole percent for stays of 30 nights or more, 0 to 100.', 0, 100),
};

const GUEST = {
  firstName: s('First name.', 100),
  lastName: s('Last name.', 100),
  phone: z.string().max(50).nullable().describe('Phone; null clears it.'),
  language: z.string().regex(/^[a-z]{2}$/).describe('Two lowercase letters, for example sr or en.'),
  note: z.string().max(2000).nullable().describe('Note; null clears it.'),
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const addr = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, 254) : null);

// What the hotel sends the guest (outbox.service.ts of the hotel: a confirmation or a cancellation is queued in the
// same transaction, to the e-mail of the holder, and skipped when there is none).
const BOOK_NOTICE = (p: Record<string, unknown>): string => {
  const email = addr(isObj(p.holder) ? p.holder.email : undefined);
  return email
    ? `Hotel šalje gostu e-poštu o potvrdi rezervacije na adresu ${email} (adresa je iz zahteva za rezervaciju).`
    : 'U zahtevu nema e-pošte gosta, pa hotel ne šalje potvrdu rezervacije nikome.';
};
const CANCEL_NOTICE = (_p: Record<string, unknown>, current: unknown): string => {
  if (!isObj(current)) return 'Hotel šalje gostu e-poštu o otkazivanju rezervacije, ali adresa gosta nije poznata pre izvršenja (pregled rezervacije nije mogao da se pročita). Ako gost nema e-adresu, ništa se ne šalje.';
  const email = addr(isObj(current.holder) ? current.holder.email : undefined);
  return email
    ? `Hotel šalje gostu e-poštu o otkazivanju rezervacije na adresu ${email} (e-pošta nosioca rezervacije). Potvrda rezervacije koja još nije poslata se ne šalje.`
    : 'Gost nema e-adresu u rezervaciji, pa hotel ne šalje obaveštenje o otkazivanju nikome.';
};

// list_hotel_companies: the hotel route takes no limit or filter (companies.controller.ts), so the answer is cut here.
const COMPANIES_MAX = 100;

const DAYS_SHOWN = 62;
const DAYS_VIEW = (current: unknown): unknown => {
  if (!Array.isArray(current)) return { unavailable: true };
  return { storedNights: current.length, days: current.slice(0, DAYS_SHOWN), ...(current.length > DAYS_SHOWN ? { notShown: current.length - DAYS_SHOWN } : {}), note: 'Nights without a row have no stored price.' };
};

const BLOCKS_CHARS = 5000;
const BLOCKS_VIEW = (current: unknown, p: Record<string, unknown>): unknown => {
  if (!isObj(current) || !Array.isArray(current.pages)) return { unavailable: true };
  const page = current.pages.find((x) => isObj(x) && x.id === p.id);
  if (!isObj(page) || !Array.isArray(page.blocks)) return { siteVersion: current.version ?? null, page: null };
  const full = JSON.stringify(page.blocks);
  const blocks = full.length <= BLOCKS_CHARS ? page.blocks : { truncated: true, count: page.blocks.length, blocks: page.blocks.map((b) => (isObj(b) ? { id: b.id, kind: b.kind, hidden: b.hidden } : null)) };
  return { siteVersion: current.version ?? null, slug: page.slug ?? null, blocks };
};

// assign_hotel_stay_unit: the room and the booking in words, not ids. Only identifying fields are taken (unit name, reservation
// number, holder name, dates, the stay's current unit); the folio is read ONLY to find its reservationId, never its amounts.
type Reader = (path: string) => Promise<unknown>;
const unitName = async (read: Reader, id: unknown): Promise<unknown> => {
  const units = await read('/units');
  const u = Array.isArray(units) ? units.find((x) => isObj(x) && x.id === id) : undefined;
  if (!isObj(u) || typeof u.name !== 'string') throw new Error('unit_unknown');
  return { name: u.name, ...(typeof u.active === 'boolean' ? { active: u.active } : {}) };
};
const ASSIGN_LOOKUPS: ToolDef['lookups'] = {
  unit: (p, read) => unitName(read, p.unitId),
  stay: async (p, read) => {
    const folio = await read(`/stays/${encodeURIComponent(String(p.id))}/folio`);
    if (!isObj(folio) || typeof folio.reservationId !== 'string') throw new Error('stay_unknown');
    const r = await read(`/reservations/${encodeURIComponent(folio.reservationId)}`);
    if (!isObj(r)) throw new Error('reservation_unknown');
    const stay = Array.isArray(r.stays) ? r.stays.find((x) => isObj(x) && x.id === p.id) : undefined;
    const h = isObj(r.holder) ? r.holder : {};
    const guest = [h.firstName, h.lastName].filter((x) => typeof x === 'string' && x).join(' ');
    let currentUnit: unknown = null;
    if (isObj(stay) && typeof stay.unitId === 'string') currentUnit = await unitName(read, stay.unitId).catch(() => ({ unavailable: true }));
    return {
      reservationNumber: r.number ?? null,
      guest: guest || null,
      ...(isObj(stay) ? { arrival: stay.arrival ?? null, departure: stay.departure ?? null } : {}),
      currentUnit,
    };
  },
};

const daysQuery = (p: Record<string, unknown>): string => {
  const scope = p.scope as { kind: string; id: string };
  return new URLSearchParams({ scope: `${scope.kind}:${scope.id}`, from: String(p.from), to: String(p.to) }).toString();
};

const read = (title: string, description: string, path: string, fields?: Spec['fields'], extra: Partial<Spec> = {}): Spec =>
  ({ title, description, cls: 'read', method: 'GET', path, fields, ...extra, hotel: {} });
const change = (title: string, description: string, method: Spec['method'], path: string, extra: Partial<Spec> = {}): Spec =>
  ({ title, description, cls: 'sensitive', method, path, ...extra, hotel: {} });

const SPECS: Record<string, Spec> = {
  // ---------------------------------------------------------------- hotels (local, no hotel call)
  [LIST_HOTELS]: { title: 'List hotels', description: 'Names of the hotels this server can act on. Use a name as the hotel parameter of every other hotel tool. Shows nothing else about them.', cls: 'read', method: 'GET', path: '/', hotel: { local: true } },

  // ---------------------------------------------------------------- reads
  list_hotel_unit_types: read('List unit types', 'Unit types (room categories) of a hotel, with capacity and whether they are active.', '/unit-types'),
  list_hotel_units: read('List units', 'Units (rooms) of a hotel with their type, state and cleanliness.', '/units'),
  list_hotel_rate_plans: read('List rate plans', 'Rate plans with board, discounts and whether they are active.', '/rate-plans'),
  list_hotel_rate_days: read('List prices per day', 'Stored nightly prices of a rate plan for one unit type (or one unit without a type). priceMinor is in minor units (para). Nights without a row are absent.', '/rate-plans/:id/days', {
    scope: z.string().regex(/^(unit_type|unit):[0-9a-fA-F-]{36}$/).describe('unit_type:<id> or unit:<id>.'),
    from: day('First night'),
    to: day('Last night plus one, at most 731 days after from'),
  }, { required: ['scope', 'from', 'to'] }),
  list_hotel_reservations: read('List reservations', 'Reservations of a hotel, at most 500, ordered by arrival. Filter by a period (stays that overlap it), a status or a text (number, guest name, e-mail, phone, external number).', '/reservations', {
    from: day('Only stays ending after this day'),
    to: day('Only stays starting before this day'),
    status: STATUSES.describe('Only this status.'),
    q: text('Text to look for, up to 100 characters.', 100),
  }),
  get_hotel_reservation: read('Get a reservation', 'One reservation with its stays, nights, guests, price and version (cancel_hotel_reservation needs the version).', '/reservations/:id'),
  search_hotel_guests: read('Search guests', 'Guests by name, e-mail or phone, at most 50.', '/guests', { q: text('Text to look for, up to 100 characters.', 100) }),
  get_hotel_calendar: read('Calendar', 'Occupancy per unit and day, at most 62 days.', '/calendar', { from: day('First day'), to: day('Last day plus one') }, { required: ['from', 'to'] }),
  get_hotel_front_desk_board: read('Front desk board', 'Arrivals, departures and guests in the house for one day (today at the hotel when day is left out).', '/front-desk/board', { day: day('The day') }),
  get_hotel_housekeeping_board: read('Housekeeping board', 'Every unit with its cleanliness, open task and the stay in it.', '/housekeeping/board'),
  get_hotel_business_day: read('Business day', 'The open business day of the hotel.', '/business-day'),
  get_hotel_occupancy_report: read('Occupancy report', 'Occupancy of the hotel for a period of at most 366 days.', '/reports/occupancy', { from: day('First day'), to: day('Last day plus one') }, { required: ['from', 'to'] }),
  get_hotel_revenue_report: read('Revenue report', 'Revenue of the hotel for a period of at most 366 days, per day or per month. Amounts are in minor units (para).', '/reports/revenue', {
    from: day('First day'),
    to: day('Last day plus one'),
    granularity: z.enum(['day', 'month']).describe('Default day.'),
  }, { required: ['from', 'to'] }),
  get_hotel_daily_report: read('Daily report', 'One row per day for a period of at most 366 days.', '/reports/daily', { from: day('First day'), to: day('Last day plus one') }, { required: ['from', 'to'] }),
  get_hotel_site: read('Get the website draft', 'The website content of the hotel: look, pages and blocks, with the version that replace_hotel_site_blocks needs.', '/site'),
  list_hotel_booking_requests: read('List booking requests', 'Requests from the website and the booking widget that wait for the hotel. The model receives the guest contact data (name, phone, e-mail).', '/booking-requests', { status: text('Only this status.', 30) }),
  get_hotel_booking_request_count: read('Count booking requests', 'How many booking requests wait for the hotel.', '/booking-requests/count'),
  list_hotel_business_days: read('List closed business days', 'Closed business days of a period.', '/business-days', { from: day('First day'), to: day('Last day plus one') }),
  get_hotel_closed_business_day: read('Get a closed business day', 'One closed business day (day is YYYY-MM-DD).', '/business-days/:day'),
  list_hotel_companies: read('List companies', 'Companies that pay on account. The model receives their billing data (names, tax ids, addresses). Only the first 100 are returned (the hotel has no limit or filter); the answer says the total.', '/companies', undefined, { maxItems: COMPANIES_MAX }),
  get_hotel_company: read('Get a company', 'One company. The model receives its billing data (name, tax id, address).', '/companies/:id'),
  get_hotel_folio: read('Get a folio', 'The folio of a stay: charges, payments, refunds and balance, in minor units (para). The model receives the charges and payments of the guest. id is the stay id.', '/stays/:id/folio'),
  list_hotel_folio_documents: read('List folio documents', 'Documents (non-fiscal bills) issued for a stay. The model receives their charges and the billed party. id is the stay id.', '/stays/:id/folio/documents'),
  get_hotel_folio_document: read('Get a folio document', 'One folio document with its lines. The model receives the charges and the billed party.', '/folio-documents/:id'),
  get_hotel_tourist_tax_report: read('Tourist tax report', 'Tourist tax for a period.', '/reports/tourist-tax', {
    from: day('First day'),
    to: day('Last day plus one'),
    granularity: z.enum(['day', 'month']).describe('Default day.'),
  }, { required: ['from', 'to'] }),
  list_hotel_maintenance_issues: read('List maintenance issues', 'Reported problems in units and their status.', '/maintenance/issues'),
  get_hotel_legal_profile: read('Get the legal profile', 'Legal and tax data of the hotel (name, tax id, address), read only.', '/legal-profile'),
  list_hotel_reservation_messages: read('List reservation messages', 'E-mails sent to the guest of a reservation and whether they were delivered. The model receives the guest e-mail address and the messages. id is the reservation id.', '/reservations/:id/messages'),

  // ---------------------------------------------------------------- more reads (a key may GET these; none changes anything)
  get_hotel_business_settings: read('Get the business settings', 'VAT rates, accommodation VAT, tourist tax mode and amount, no-show charge and the automatic day-close time. Money settings, read only.', '/settings/business'),
  get_hotel_check_out_preview: read('Check-out preview', 'What a check-out of this stay would show: balance and nights not yet posted, in minor units (para). Only previews; nothing is checked out. id is the stay id.', '/stays/:id/check-out-preview'),
  get_hotel_change_dates_preview: read('Change-dates preview', 'The price effect of moving a stay to other dates. Only previews; nothing is changed. id is the stay id.', '/stays/:id/change-dates-preview', { arrival: day('New arrival'), departure: day('New departure') }, { required: ['arrival', 'departure'] }),
  list_hotel_card_links: read('List card payment links', 'Payment links of a reservation and their status, without the link itself. Read only. id is the reservation id.', '/reservations/:id/card-links'),
  list_hotel_users: read('List hotel users', 'Users of the hotel: name, role and whether active. No credentials.', '/users'),
  get_hotel_online_settings: read('Get the online booking settings', 'Allowed website origins and the public widget key of the booking widget.', '/settings/online'),
  get_hotel_portal_settings: read('Get the guest portal settings', 'Settings of the guest portal (online check-in).', '/settings/portal'),
  list_hotel_cleaners: read('List cleaners', 'Cleaners of the hotel. No access tokens.', '/cleaners'),
  get_hotel_hub_status: read('Get the hub status', 'Whether the hotel is paired with its hub, connected, the last error and how many changes are pending or failed. Not the licence state.', '/hub/status'),
  list_hotel_ical_conflicts: read('List channel conflicts', 'Conflicts between imported channel calendars and the hotel own bookings.', '/ical/conflicts', { status: text('Only this status, e.g. open.', 40) }),
  list_hotel_ical_feeds: read('List channel feeds', 'Imported channel calendar feeds (host of the address only).', '/ical/feeds'),
  list_hotel_pos_devices: read('List POS devices', 'POS devices linked to the hotel. No credentials.', '/pos/devices'),
  list_hotel_site_versions: read('List website versions', 'Published versions of the hotel website.', '/site/versions'),

  // ---------------------------------------------------------------- units and unit types
  create_hotel_unit_type: change('Create a unit type', 'Creates a unit type (room category).', 'POST', '/unit-types', {
    fields: UNIT_TYPE,
    required: ['code', 'name', 'capacity'],
  }),
  update_hotel_unit_type: change('Update a unit type', 'Changes the given fields of a unit type; active=false switches it off (refused while it has active units).', 'PATCH', '/unit-types/:id', {
    fields: { ...UNIT_TYPE, active: ACTIVE },
  }),
  create_hotel_unit: change('Create a unit', 'Creates a unit (room). The licence limits how many active units a hotel may have.', 'POST', '/units', {
    fields: UNIT,
    required: ['name'],
  }),
  update_hotel_unit: change('Update a unit', 'Changes the given fields of a unit; active=false takes it out of service. Refused while the unit has a stay or a block that is not over and the type or active state would change.', 'PATCH', '/units/:id', {
    fields: { ...UNIT, active: ACTIVE },
  }),
  set_hotel_unit_cleanliness: change('Set the cleanliness of a unit', 'Sets a unit to clean, dirty or inspected.', 'PUT', '/units/:id/cleanliness', {
    fields: { status: CLEANLINESS.describe('New cleanliness.') },
    required: ['status'],
  }),

  // ---------------------------------------------------------------- rate plans and prices
  create_hotel_rate_plan: change('Create a rate plan', 'Creates a rate plan (price list). Prices per night are set afterwards with set_hotel_rate_days.', 'POST', '/rate-plans', {
    fields: { ...RATE_PLAN, board: BOARDS.describe('Board: RO room only, BB with breakfast, HB half board, FB full board. Default RO.') },
    required: ['code', 'name'],
  }),
  update_hotel_rate_plan: change('Update a rate plan', 'Changes the given fields of a rate plan, including the 7 and 30 night discounts; active=false stops it being sold. The board cannot be changed through a key.', 'PATCH', '/rate-plans/:id', {
    fields: { ...RATE_PLAN, active: bool('Whether the plan can be sold.') },
  }),
  set_hotel_rate_days: change('Set prices per day', 'Sets the price and/or the closed flag of every night in [from, to) of a rate plan for one scope: a unit type, or a unit that has no type. priceMinor is a whole number in minor units (para): 8000 RSD is 800000. A field that is left out keeps its stored value. Send priceMinor or closed (or both).', 'PUT', '/rate-plans/:id/days', {
    fields: {
      scope: z.object({ kind: SCOPE_KIND.describe('unit_type, or unit for a unit without a type.'), id: uuid('The unit type or unit.') }).strict().describe('What the prices are for.'),
      from: day('First night'),
      to: day('Last night plus one, at most 731 days after from'),
      priceMinor: int('Price per night in minor units (para), 0 or more.', 0, Number.MAX_SAFE_INTEGER),
      closed: bool('true closes the nights for sale, false opens them.'),
    },
    required: ['scope', 'from', 'to'],
    before: '/rate-plans/:id/days',
    beforeQuery: daysQuery,
    beforeView: DAYS_VIEW,
  }),

  // ---------------------------------------------------------------- reservations and guests
  book_hotel_reservation: change('Book a reservation', 'Creates a reservation with one or more stays. Prices come from the rate plan. A company or a guarantee cannot be set through a key. Give unitTypeId or unitId on every stay.', 'POST', '/reservations', {
    fields: {
      source: SOURCES.describe('Where the booking comes from.'),
      channel: text('Channel name, needed with externalId.', 50),
      externalId: text('Booking number at the channel.', 200),
      holder: HOLDER.describe('The person who books.'),
      note: text('Note.', 2000),
      stays: z.array(STAY).min(1).max(20).describe('One to 20 stays.'),
    },
    required: ['source', 'holder', 'stays'],
    notice: BOOK_NOTICE,
  }),
  cancel_hotel_reservation: change('Cancel a reservation', 'Cancels a reservation and gives its nights back. version is the one from get_hotel_reservation; a stale version is refused. The hotel answers 409 and changes nothing when the folio holds a payment: relay its message to the human, staff settle the money at the hotel. This tool never refunds.', 'POST', '/reservations/:id/cancel', {
    fields: { version: int('Version of the reservation, from get_hotel_reservation.', 1, Number.MAX_SAFE_INTEGER) },
    required: ['version'],
    before: '/reservations/:id',
    beforeKeys: ['number', 'status', 'version', 'totalMinor'],
    notice: CANCEL_NOTICE,
  }),
  assign_hotel_stay_unit: change('Assign a unit to a stay', 'Puts an expected stay on a unit of its own type (room assignment). id is the STAY id (a stay of a reservation), not the reservation id. version is the reservation version from get_hotel_reservation; a stale version is refused. The hotel refuses a guest already in the house, a unit of another type and a unit that is taken. Writes only the unit of the stay: no charge, payment or folio change.', 'POST', '/stays/:id/assign-unit', {
    fields: { unitId: uuid('The unit to put the stay on.'), version: int('Version of the reservation, from get_hotel_reservation.', 1, Number.MAX_SAFE_INTEGER) },
    required: ['unitId', 'version'],
    lookups: ASSIGN_LOOKUPS,
  }),
  update_hotel_guest: change('Update a guest', 'Changes the given fields of a guest: name, phone, language, note. The e-mail cannot be changed through a key.', 'PATCH', '/guests/:id', {
    fields: GUEST,
  }),

  // ---------------------------------------------------------------- website draft
  create_hotel_site_page: change('Create a website page', 'Adds a page to the website draft. It is not public until the hotel publishes the site.', 'POST', '/site/pages', {
    fields: { slug: s('Address of the page: lowercase letters, digits and single hyphens; not two letters, not sr, en, b, media, api, internal, placanje, portal.', 100), title: localized('Title: sr and optionally en, up to 300 characters each.', 300) },
    required: ['slug', 'title'],
  }),
  update_hotel_site_page: change('Update a website page', 'Changes the slug and the title of a page. The home page keeps an empty slug (send slug as an empty string).', 'PUT', '/site/pages/:id', {
    fields: { slug: z.string().max(100).describe('Address of the page; empty for the home page.'), title: localized('Title: sr and optionally en, up to 300 characters each.', 300) },
    required: ['slug', 'title'],
  }),
  replace_hotel_site_blocks: change('Replace the blocks of a page', 'Replaces the WHOLE list of blocks of a page in the order given. version is the site version from get_hotel_site; two edits from one version cannot both succeed. Block kinds: hero, story, rooms, gallery, restaurant, offers, testimonials, location, faq, text. Every block needs kind and hidden; the hotel checks the rest.', 'PUT', '/site/pages/:id/blocks', {
    fields: { version: int('Site version, from get_hotel_site.', 1, Number.MAX_SAFE_INTEGER), blocks: z.array(BLOCK).max(200).describe('The blocks, in order.') },
    required: ['version', 'blocks'],
    before: '/site',
    beforeView: BLOCKS_VIEW,
  }),
};

export const HOTEL_TOOLS: ToolDef[] = Object.entries(SPECS).map(([name, spec]) => build(name, spec));

export const hotelToolByName = (name: string): ToolDef | undefined => HOTEL_TOOLS.find((t) => t.name === name);
