# Wizard-only onboarding: one code per device, for every child product

**Date:** 2026-10-19
**Status:** The owner answered the three open decisions on 2026-10-19 (§14). Implementation plan: `docs/plans/2026-10-19-wizard-onboarding.md`. Nothing is implemented yet.
**Applies to:** Ugostiteljski POS (first), Hotelski sistem, stan na dan, and every future child product of Centralni admin.
**Related:** `2026-10-10-licensing-platform-design.md` (§3 connection rule, §6.1 activation, §12 POS as a child), `docs/plans/2026-10-12-phase-2-pos-as-child.md`, POS `docs/architecture/deployment-topology.md` (§4, §5), hotel `docs/specs/2026-10-10-hotel-system-design.md` (§3, §8).

---

## 1. The owner's requirement, and what "done" looks like

> Connecting must be simpler: wizards on BOTH sides. The only thing typed by hand is a code. Everything else is automated.

Done means a new restaurant goes from "Centralni admin created the subscription" to "the owner rings up a coffee on the till and it appears on the kitchen screen" like this:

1. The owner activates their account (owner invite, phase 2 Task 9) and lands in **Upravljanje lokalom**.
2. A **"Prvo pokretanje"** wizard sets up the location, stations, an owner PIN, a menu (empty or the sample menu) and tables.
3. The same wizard shows one code for the gateway and one code per till or kitchen screen.
4. Each device opens on **"Unesite kod"**. The owner types the code there, and that is all they type.
5. The wizard shows every device going green, live.
6. On the till, the owner logs in with **their PIN alone**.

The owner never types an IP address, a UUID, a token, a tenant ID or an email address on a device. They also never visit the gateway's own page.

## 2. What exists today (read from the code, 2026-10-19, branch `menu-images`)

- **A provisioned restaurant is empty.** `parent-link/tenant-provisioning.service.ts` creates the tenant, a legal entity and the roles. It creates no **location**, no stations, no menu, no tables, and no employee with a PIN. The connect wizard then says "Još nema aktivnih lokacija".
- **Gateway link** (`admin-web …/locations/connect/page.tsx`, `site-gateway/bootstrap/cloud-link.ts`). The cloud mints a 10-character code (alphabet `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, `PAIRING_CODE_TTL_MS` = 10 min, SHA-256 at rest). Redemption is already a claim (`claimPairingCode`: a conditional UPDATE on `redeemed_at IS NULL`). The owner has to type the gateway's address, open its `/admin` page and type the **admin token**. The link is stored atomically in `cloud-link.json`, and the licence is activated through the parent's activation code.
- **Till and kitchen codes are local to the gateway.** `POST /api/pairing/generate` (admin token or a paired device) mints 6 digits valid for 5 minutes. `POST /api/pairing/verify` (rate-limited) returns a 64-hex credential once, and the gateway keeps only its SHA-256. The cloud never learns about terminals. Device auth (`core/device-auth.ts`: default-deny, `X-Device-ID` + `X-Device-Credential`, one uniform 401) is sound and stays as it is.
- **pos-web and kds-web are served by cloud-side nginx** (`/api/backend` is proxied to cloud-api, with `PROXY_IDENTITY_*` per origin). pos-web reaches the gateway at a **build-time** URL (`VITE_GATEWAY_BASE_URL`). PIN login is `{tenantId, employeeCode, pin}` sent to `/employees/verify-pin`, with a **client-supplied tenant**. kds-web uses an email login and a cloud WebSocket, and has no pairing.
- **There is no cloud → gateway channel.** The gateway only calls out (heartbeat every 45 s, outbox, licence poll). That matches licensing spec §3.
- **Things that can be reused:** `demo-catalog.ts` and the `demo-menu.ts` writer (33 items, station codes `Kitchen`/`Beverages`/`Pastry`), the location, area and table services, `@platform/licensing` and `@platform/money`. `@platform/glass-ui` is ruled but not built. The hotel repo is spec-only, on the same stack.

## 3. The model in one paragraph

Every device is paired by **one opaque, single-use code issued by the product's cloud from a wizard**. The code is an index to a server-side **grant**. The grant says which tenant, location, device type, station and name the device gets, and which **pairing authority** will hold the device's credential. For POS, the pairing authority is the site gateway, because tills talk to it over the LAN. For hosted stan na dan, it is the cloud itself. Devices find their authority by **landing on its origin**: the gateway serves the till and kitchen apps itself. A device with no address yet gets one from a **cloud lookup keyed by the code**. Redemption is always a **claim** (a conditional UPDATE with the returned row checked), never check-then-write. The credential is minted by the authority, shown once, and stored only as a hash.

## 4. Device side: first run (till, kitchen screen, future types)

### 4.1 How a device finds its gateway. Decision: the gateway is the origin, and a cloud lookup gets you there

**Pick: the gateway serves pos-web and kds-web itself (origin = gateway), and acts as a reverse proxy for every cloud call. A device with no address starts at one constant product URL. Typing the code there redirects it to its gateway through a cloud lookup keyed by the code.**

Why the gateway has to be the origin, regardless of discovery:

- In production the cloud apps are `https`. A cloud-served pos-web calling `http://192.168.x.x:3100` is a public page fetching a private address. Chrome's Local Network Access puts a **permission prompt** on exactly that (`fetch`, subresources and subframes, prompt launching in Chrome 142). On a till it is a pop-up the cashier does not understand. Staging only works today because everything is plain `http`.
- A top-level navigation from the cloud page to the gateway is **not** gated by Local Network Access, and a private IP literal is exempt from mixed-content checks. That makes a one-time redirect safe where cross-origin calls are not.
- The deployment topology already says devices talk to the gateway and do not go to the cloud directly (§4.2, §5.3). Today's code contradicts it. This design brings the code back in line with it.

Discovery options I weighed:

| Option | Verdict |
|---|---|
| mDNS / DNS-SD (`pos-gateway.local`) | **Fallback only.** Windows resolves `.local`. Chrome on Android, the likely till and kitchen hardware, does not reliably. Guest-Wi-Fi isolation and many routers drop multicast. |
| Cloud lookup by code (gateway reports its LAN URLs in its heartbeat) | **Primary for device codes.** Works across every OS. The code already carries the authorisation. |
| Cloud rendezvous by public IP (an unlinked gateway announces itself to the cloud, keyed by its NAT egress IP, the way Philips Hue's N-UPnP discovery works) | **Primary for the gateway link code only**, because an unlinked gateway has no identity the cloud could key on. |

The flow:

1. Every device (and the kiosk's home page) starts at one constant URL for the product, for example `https://<cloud>/uredjaj`. It is the same for every restaurant, so it is not configuration. The page shows only **"Unesite kod"**.
2. `POST /onboarding/locate {code}` is rate-limited and **does not consume the code**. It returns where the code's authority is:
   - for a device code: the LAN URLs the bound gateway reported in its last heartbeat;
   - for a gateway link code: unlinked gateways seen from the caller's public IP in the last 10 minutes.
3. The browser navigates to `http://<gateway-lan>:3100/#kod=K7QM3XPA`. The code goes in the fragment, so it is never sent to a server or written to a log. The gateway-served app reads the fragment, redeems the code on its own origin, and then clears the fragment.

   An `http://192.168.x.x` origin is not a secure context, so it cannot register a service worker or install as a PWA. The **start page** carries that role instead. It is `https` and service-worker-cached, so it loads offline. On redeem it receives a `locatorToken` and stores `{gatewayUrl, locatorToken}` in its own localStorage. On every later boot it redirects straight to the gateway. When the start page is online, it first asks the cloud for the gateway's current address (`POST /onboarding/devices/where {locatorToken}`), so a gateway whose DHCP address changed is still found. The kiosk home page stays one constant URL forever.
4. If the lookup finds nothing (no internet, multicast blocked, a different public IP), the start page says so plainly: **"Gateway nije pronađen. Na kasi otvorite adresu prikazanu u Upravljanju lokalom ili na nalepnici gateway-a."** The wizard in Upravljanje lokalom always shows the gateway's address as a link and a QR code, taken from the heartbeat. The gateway's installer prints the address on its last screen, and the box carries a sticker. mDNS advertising (`http://pos-gateway.local:3100`) is the third fallback. It is **not** in the first implementation plan, because the first two cover the same failure without a new dependency. Add it if spike A or the field shows a need.

The gateway's proxy replaces nginx's role. It forwards `/api/backend/*` and `/ws/kds` to cloud-api, authenticated **as the gateway** (its device credential), plus the terminal's ID (§4.3). It rewrites `Set-Cookie` for the LAN origin (drops `Secure` and `Domain`, keeps `HttpOnly` and `SameSite=Lax`). It rejects any request whose `Origin` is not its own. cloud-api's proxy identity gains one more class, "a gateway device vouching for its terminal", in addition to the fixed nginx origins.

### 4.2 What the code carries. Decision: nothing

A code is **8 characters from the existing alphabet `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`**, which gives 40 bits. It is displayed as `K7QM 3XPA`. It is single-use, expires 10 minutes after issue (`PAIRING_CODE_TTL_MS`), and is stored only as a SHA-256 hash. It is opaque. The code's type is a column on the grant, never inferred from the code's length or a prefix. The grant row holds everything the device will get:

`{ tenantId, locationId, productKey, deviceType, authority: {kind: 'gateway', deviceId} | {kind: 'cloud'}, stationId?, displayName, createdByEmployeeId, expiresAt, claimedAt, claimedDeviceId }`

For POS, the grant is the existing `device_pairing_codes` table extended with `authority_device_id`, `station_id` and `display_name`. Its `claimPairingCode` claim already has the right semantics, so a second table would only duplicate it.

Gateway link codes move to the same 8-character format. The parent's 72-hour installation activation codes are a different thing and stay as they are. That code is never typed by anyone. It travels inside the redeem response.

Why opaque: nothing leaks if a code is photographed, a grant can be revoked or re-issued without a format change, and the TTL lives on the server.

Why 40 bits: the locate endpoint is global, so the code space is shared across tenants. With 10,000 live codes, one guess has about a 1-in-10⁸ chance of hitting any of them. Per-IP plus global rate limits on locate and redeem keep that negligible inside a 10-minute TTL. The 6-digit gateway code survives only as the offline fallback (§8), where the rate limit is per LAN.

### 4.3 Redemption, the credential model, and the kitchen screen

- **Redeem-through, not relay.** The device calls its own origin: `POST /api/pairing/redeem {code}`. The gateway forwards the claim to the cloud with its own credential: `POST /devices/pairing-codes/claim-terminal {code}`. The cloud claims the grant only if `redeemed_at IS NULL AND expires_at > now() AND authority_device_id = <calling gateway> AND tenant matches`, checks the returned row, and creates the terminal's cloud device row (`pos`/`kds`, new column `parent_device_id` = the gateway, station, `credential_hash` NULL, enforced by a CHECK so that NULL is allowed only when a parent is set) **in the same transaction**. Every cloud path that authenticates a device by credential must reject a row with a NULL hash before comparing anything. Then the gateway mints the terminal's credential, stores its hash in its local `device` table under the **same device ID**, and returns `{deviceId, credential}` once. Nothing ever has to be pushed to the gateway in advance. The cloud stays the single claim point, so the cloud and the gateway cannot disagree about who used a code.
- **Credential model: unchanged.** It is still `X-Device-ID` + `X-Device-Credential`, 32 random bytes, SHA-256 at rest, verified by the gateway with a timing-safe comparison. The cloud never sees a terminal's credential: terminals never talk to the cloud directly, and the gateway vouches for them. The terminal's tenant comes from the grant, never from the client. That keeps today's guarantee in `utils/tenant.ts`.
- **Kitchen screen.** It moves to code pairing and loses its email login. If the grant names a station (the wizard asks "Za koju stanicu?" when issuing a kitchen code), the screen opens straight onto that station's board. Otherwise it shows a station picker once ("Izaberite stanicu") and stores the choice on the screen itself; the cloud device row keeps only the station the grant named (`kitchen_station_id`). (Plan Task 26, pre-flight Finding 32.) Changing the station later needs a manager PIN on the screen.
- **Staff identity on the kitchen screen: not needed.** A kitchen screen is a station, not a person. Bumps and recalls are attributed to the device and the station, which is how a kitchen actually works: whoever is at the pass. cloud-api gets a **device principal** for `kds` with a fixed permission set (view the board, change ticket status for its own location), scoped to the gateway's tenant and location. Anything beyond that, such as unpairing or changing the station, asks for **"PIN menadžera"**.

## 5. Admin side: the wizard in Upravljanje lokalom

- **It issues every code.** The gateway link code comes first. Once the gateway reports in, the owner chooses device codes from a list: "Kasa", "Kuhinjski ekran (stanica …)". Each code appears with its countdown, and **"Novi kod"** re-issues it in one click. The owner never visits the gateway page. That page stays for diagnostics only, restyled with `@platform/glass-ui` as "Povezivanje uređaja".
- **Live device status.** The gateway's heartbeat gains a body: `{ lanUrls[], appVersion, terminals: [{id, lastSeenAt, appVersion}] }`. Its response gains `{ nextHeartbeatSec, revokedTerminalIds[] }`. While the tenant has unclaimed grants bound to that gateway, the cloud answers `nextHeartbeatSec: 5`, and otherwise 45. So the wizard is live while it is open, and the cloud still never calls the installation (licensing spec §3). The wizard shows each device as **"Čeka kod" → "Povezan" → "Na mreži"**, or **"Van mreže (poslednji put pre 3 min)"**.
- **The admin token leaves the normal flow.** Linking an **unlinked** gateway is authorised by the link code alone: `POST /api/cloud-link` moves from `ADMIN_ONLY_ROUTES` to "exempt while unlinked, refused once linked". `GATEWAY_ADMIN_TOKEN` becomes optional. If it is set, it still opens the diagnostic and outbox pages. It is never asked for in a wizard.

**Security argument (LAN attacker, for example a guest on a flat restaurant network):**

| An attacker on the LAN **can** | Why it is acceptable, or how it is mitigated |
|---|---|
| See an **unlinked** gateway (through rendezvous, only from the same public IP) and link it to **their own** tenant with a code from their own account. | They need a live POS subscription of their own. The box then shows **"Povezan sa: <naziv restorana>"** on every device screen. The owner's wizard never sees its own code claimed and says **"Gateway je povezan sa drugim nalogom — pozovite podršku"**. The window is minutes, on a box with no data yet. Accepted, and stated here. |
| Sniff plain-http LAN traffic: terminal credentials and session cookies. | True today as well, with the same exposure. TLS on the LAN is a non-goal (§9). Mitigation is network-level: a separate operational LAN (topology §5.2). |
| Read the gateway's metrics and health counters. | Unchanged, and already accepted in `device-auth.ts`. |

| An attacker on the LAN **cannot** | Because |
|---|---|
| Guess a live code | 40 bits, 10 min TTL, single use, per-IP and global rate limits, hash-only storage. |
| Guess a PIN on a paired till | PIN-only login makes one guess cover the tenant's whole PIN space. Rate limits are keyed per terminal, not per IP, because every till reaches the cloud from the gateway's one address. A terminal is locked after 5 failures (60 s, doubling to 15 min), and the whole tenant after 30 failures in 15 min (5 min). A locked request never reaches the PIN lookup. (Plan Tasks 16–17, pre-flight Finding 15.) |
| Use a device code at a different gateway | The claim is conditional on `authority_device_id` = the calling gateway's authenticated ID. |
| Mint codes | Codes come only from the cloud (owner session, `settings.manage`) or, offline, from an already-paired till (§8). That route already accepts any paired device today; the till only shows the button to an employee whose cached session has `settings.manage`. Accepted residual, unchanged from today. |
| Re-link a linked gateway | Linking is refused once `cloud-link.json` exists. Re-linking starts in Upravljanje lokalom (§8), never on the LAN. |
| Make the cloud trust a stray device | Terminals have no cloud credential. The gateway vouches for them, with its own credential, and the tenant always comes from the gateway's device row. |

## 6. "Prvo pokretanje": a new restaurant is never a dead end

It runs on the owner's first login after account activation and stays as a dashboard card (**"Završite prvo pokretanje"**) until finished. Steps, each one idempotent:

| # | Step (UI title) | What it does | Natural key / claim |
|---|---|---|---|
| 1 | "Lokal" | Creates the location. Name and address are pre-filled from the parent's client record. | One location per first run, keyed on `(tenant, onboarding)`. |
| 2 | "Stanice" | Creates **Kuhinja** (`Kitchen`), **Šank** (`Beverages`), **Poslastičarnica** (`Pastry`) with check boxes, rename allowed. The codes match `demo-catalog.ts`, so the sample menu routes to them. | `(location, code)` unique, `INSERT … ON CONFLICT DO NOTHING`. |
| 3 | "Vaš PIN za kasu" | Sets the owner employee's PIN (4–6 digits). Shows **"Na kasi se prijavljujete samo ovim PIN-om."** | Update the owner row through the `owner_pin` claim: the first call sets the PIN, and a repeat answers 409 "already set". The PIN is changed later in Upravljanje lokalom (`PUT /employees/:id/pin`, "Postavi PIN"). The unique PIN index (§6.1) is the guard against duplicates. (As built in Phase 1; pre-flight Finding 32.) |
| 4 | "Meni" | **"Počni sa praznim menijem"** or **"Učitaj primer menija"**. The sample is copied into **their** tenant as ordinary, editable rows (the `demo-menu.ts` writer, without the demo scenario around it). Photos stay shared asset URLs. | A claim row `onboarding_step(tenant,'menu')` inserted with `ON CONFLICT DO NOTHING RETURNING` **in the same transaction** as the copy. A second click copies nothing. It is offered only while the catalog is empty. |
| 5 | "Stolovi" | "Koliko stolova imate?" (default 10). Creates area **"Sala"** and tables 1..N. | `(location, number)` unique. |
| 6 | "Povezivanje" | The connect flow from §5: the gateway code, then device codes, with live status. | Grants are rows. Re-entering shows the existing ones. |

Resumability: progress is kept in `onboarding_steps (tenant_id, step_key, status: done|skipped, completed_at, result_ref)`. The wizard opens at the first step that is neither done nor skipped. Every step except 1 can be skipped ("Preskoči"). A skipped step stays reachable from the card. Steps 2 to 5 call the same services the regular screens use, so nothing created here is special.

Provisioning stays as it is (tenant, legal entity, roles). The **first run** creates the location rather than the provisioner, because the owner should name it.

### 6.1 PIN-only login on a paired till (owner decision 3)

- A till that is paired to a gateway logs staff in with **the PIN alone**: `POST /employees/verify-pin {pin}`, sent through the gateway proxy. The **tenant and location come from the gateway's authenticated device row**, never from the body. That also removes today's client-supplied `tenantId`. Attempts are limited per terminal and per tenant (threat table in §5).
- A salted argon2 `pin_hash` cannot be searched, so employees get a second column, `pin_lookup` = HMAC-SHA256(`PIN_LOOKUP_KEY`, `tenantId:pin`). It has a **unique index on `(tenant_id, pin_lookup)`**. Login finds the row by `pin_lookup` and then still verifies `pin_hash`. Setting a PIN that someone else already uses fails on the unique index, not on a prior read (claim, don't check-then-write), with **"Ovaj PIN već koristi drugi zaposleni. Izaberite drugi."**
- **Uniqueness is tenant-wide, which is stricter than "per location".** `employees.location_id` is nullable (NULL = works at every location), so a per-location unique index cannot express it. For a one-location restaurant the two rules are the same. For chains, it costs PIN space of 10⁴–10⁶ per tenant. Recorded as a decision (§13).
- The lookup key is a server secret (`PIN_LOOKUP_KEY`, required at start-up, no default). With it missing, cloud-api refuses to start rather than log people in with a guessable digest.
- `employeeCode` stays in the data model for reports and back-office use. The till no longer asks for it. The old `{tenantId, employeeCode, pin}` body is accepted only from the legacy cloud-served origin during the migration window (§9), then removed.

## 7. Shared capability in Platform Kit: `@platform/onboarding`

It is one package with two subpath exports and no framework dependency. UI primitives (the step rail, the code display with its countdown, the "Unesite kod" keypad) go into `@platform/glass-ui`, per the 2026-10-17 ledger ruling.

- `@platform/onboarding/pairing`
  - Codes: `generateCode()` (8 characters from the alphabet, CSPRNG via `crypto.getRandomValues`; the alphabet has 32 symbols, which divide 256, so a byte modulo 32 is unbiased — a test pins that, so a future alphabet change cannot introduce bias silently), `normalizeCode()` (strips spaces and hyphens and uppercases; there is no `0→O`/`1→I` mapping, because the alphabet holds none of `0`, `1`, `O`, `I`, so a mapped character could never match — pre-flight Finding 25), `hashCode()`, and a `DEFAULT_TTL_MS` of 10 minutes.
  - Credentials: `mintCredential()` (32 bytes, hex), `hashCredential()`, `verifyCredential()` (timing-safe, length-checked).
  - The grant contract: `Grant`, `ClaimResult`, and **`GrantStore`**, an interface the product implements over its own database. Its single required method is `claim(codeHash, authorityId, now)`, documented as a conditional UPDATE whose returned row decides the outcome. Test vectors and a conformance suite (`runGrantStoreConformance(store)`) prove two concurrent claims produce exactly one winner, and that an expired, used or foreign-authority code fails with a distinct reason.
  - Authority kinds: `'local'` (a box on the LAN holds the credentials: POS gateway, hotel-api, hotel-device-agent) and `'cloud'` (hosted products).
- `@platform/onboarding/steps`
  - `StepDefinition { key, title, skippable, run(ctx): Promise<StepResult>, isDone(ctx) }`, with a `run` that must be idempotent (the conformance suite runs every step twice), and `FirstRunPlan = StepDefinition[]`. Each product registers its own device types and steps. The package knows no product.

**Hotelski sistem** (authority `local` = `hotel-api`; `hotel-device-agent` pairs as a device):
- Device types: `reception_terminal`, `housekeeping_tablet` (PWA), `device_agent` (card encoders, printers, L-PFR), `pos_link` (a POS gateway pairing to hotel-api for folio charges, with the code issued in hotel-web).
- First run: "Objekat i pravni profil" → "Tipovi soba i sobe" ("Učitaj primer") → "Cenovnik" → "Korisnici recepcije" → "e-Turista" → "Povezivanje uređaja".

**Stan na dan** (usually a `hosted` installation, so authority `cloud`, no box at all):
- Device types: `host_phone` (the host's PWA), `cleaner_phone`. Smart locks pair through the vendor's cloud, not with our codes.
- First run: "Jedinica i adresa" → "Kućni red" (template) → "Cene i naknade" → "e-Turista" → "Telefon domaćina".
- With a `cloud` authority, the code's lookup returns the cloud origin itself. The redirect step disappears, and the start page *is* the app.

## 8. Offline behaviour, revocation, re-pairing, old pairings

- **Offline after pairing:** nothing changes. Terminals authenticate against the gateway locally, and the gateway keeps its outbox. Anything that already needed the cloud still needs it. Today that includes PIN login (`/employees/verify-pin`) and the kitchen board. This design does not make those offline-capable. It does make the gateway proxy the single place where a local fallback can be added later.
- **Pairing while the internet is down:** cloud codes cannot be claimed. Fallback: on a till that is already paired, an employee who is already logged in and has `settings.manage` in the session cached on the till opens "Dodaj uređaj". A PIN cannot be verified offline, because verify-pin is a cloud call. The till asks the gateway for a local 6-digit code (today's `POST /api/pairing/generate`, already allowed to paired devices). The gateway reports that device in its next heartbeat, and the cloud creates its row marked **"upisan bez interneta"**. A fresh site with no internet and no paired till cannot pair, and the screen says exactly that.
- **Revoking a terminal:** "Ukloni uređaj" in Upravljanje lokalom sets the cloud row to `revoked`. The next heartbeat response carries `revokedTerminalIds`, the gateway revokes the local row, and the terminal's next request gets the uniform 401. The terminal then shows `REPAIR_MESSAGE`. The latency is one heartbeat. While the gateway is offline, the revocation waits, which matches how the licence lease works. Revoking locally on the gateway (through a till with a manager PIN) is always immediate.
- **Replacing or re-linking a gateway:** "Zameni gateway" revokes the gateway's cloud device. The old box gets a 401 marked revoked on its heartbeat and enters **"Odvezan"**. It shows the setup screen again but **keeps its outbox**. It refuses to link to a *different* tenant while unsynced money events remain (**"Na ovom gateway-u ima neposlatih računa — povežite ga ponovo sa istim lokalom"**). It may link to the same tenant, and the outbox resumes. Unsynced payments never vanish and never land in the wrong restaurant. `ODVEZI-GATEWAY.cmd` remains the break-glass tool for someone at the box.
- **Pairings from before the change:** credentials stay valid, because the credential model does not change. But a terminal moving from the old origin (`:18081`) to the gateway origin starts with **empty localStorage**, because storage is per origin. It therefore shows "Unesite kod". That is honest, not silent: the old origin shows the migration banner (§9) first. A credential without a tenant is still dropped with `REPAIR_MESSAGE`, as today.

## 9. Migration from today's flow

POS is not in production (licensing spec §2). The only paired devices are on NAS staging, so the migration protects the owner's staging devices, not a fleet.

1. A new gateway version serves the apps and the proxy, and adds `/api/pairing/redeem`. The old routes stay: `/api/pairing/verify` with 6 digits (now the offline fallback) and the admin-token pages. Gateways linked earlier keep `cloud-link.json` unchanged.
2. The old cloud-served origins (`:18081`/`:18082`) keep working for one staging cycle and show a banner: **"Ovaj ekran se seli na gateway. Otvorite: http://<gateway>:13100 i unesite novi kod iz Upravljanja lokalom."** The address comes from the heartbeat, through the cloud. The kitchen screen's email login keeps working there during that cycle.
3. Once the owner confirms every staging device is on the gateway origin, the old origins serve only a redirect page, and email login is removed from kds-web.
4. Dev mode (`localhost`, no gateway) keeps the cloud-served build behind a build flag, so `npx vitest`/Playwright setups do not change.
5. The connect wizard's steps "Adresa gateway-a…" and "upišite administratorski token" are deleted in the same release that ships redeem-through. They are not left as alternatives.

## 10. Non-goals and anti-goals

**Non-goals:** **gateway-less POS restaurants** (owner decision 2: every POS restaurant has a gateway box; the `cloud` authority exists only for hosted products such as stan na dan); TLS on the restaurant LAN; offline PIN login and offline kitchen board; vendor smart-lock pairing; QR scanning on devices (a camera is not guaranteed; the QR in §4.1 is for opening a URL on a phone); the hotel implementation itself (only its hooks); changing the licence activation flow.

**Anti-goals: this is a failure even if it technically works when:**
- the owner still has to type anything other than a code on a device: an address, a UUID, an email, a token;
- any screen the owner sees shows a raw UUID ("ID klijenta", device IDs). Names only. IDs go in a "Tehnički detalji" disclosure for support;
- a step reports "Povezano" before the device is actually heard from (the "never fake success" rule: the wizard turns green only on a heartbeat or terminal seen **after** the claim);
- a code can be used twice, or two devices end up holding the same grant;
- the fallback path quietly becomes the normal path, for example because the cloud lookup fails on the owner's Android tills and everyone types the address from the sticker. That calls for a fix, not acceptance;
- a re-link or revocation loses unsynced payments or files them under another tenant;
- any UI string other than "Centralni admin" contains "admin". That rules out "Pozovite administratora" (in today's `PAIRING_MESSAGES['unconfigured-gateway']`), "administratorski token", and "admin stranica";
- Serbian copy mixes dialects. The connect page uses ijekavian ("Provjera veze", "ovdje") next to ekavian everywhere else. **All new and touched copy is ekavian.**

## 11. Happy path (sequence)

```text
Owner        Upravljanje lokalom      cloud-api                  Gateway (LAN)               Till / kitchen screen
  |                 |                     |                            |                              |
  | first login     |                     |                            |                              |
  |---------------->| Prvo pokretanje     |                            |                              |
  |                 | steps 1-5 -------->| location, stations, PIN,   |                              |
  |                 |                     | menu copy, tables (idemp.) |                              |
  |                 | "Kod za gateway" -->| grant G (site_gateway)     |                              |
  |<- K7QM 3XPA ----|                     |                            |                              |
  |                 |                     |<-- announce (unlinked, LAN url, public IP) --------------|  (gateway boot)
  | types code on first device screen at https://<cloud>/uredjaj --------------------------------------------->|
  |                 |                     |<----------------------------------------- locate(code) ---|
  |                 |                     |-- unlinked gateway behind your IP: http://192.168.1.20:3100 -->|
  |                 |                     |                            |<--- navigate #kod=K7QM3XPA ---|
  |                 |                     |<-- redeem G (claim) -------|                              |
  |                 |                     |-- creds + activation code->| link, licence, restart        |
  |                 |                     |<-- heartbeat {lanUrls} ----|                              |
  |                 |<-- "Gateway na mreži"|                           |                              |
  |                 | "Kasa" ------------>| grant T (pos, authority=GW)|                              |
  |<- 4HNW 8RZE ----|                     |                            |                              |
  | types code on till ------------------------------------------------------------------------------------>|
  |                 |                     |<----------------------------------------- locate(code) ---|
  |                 |                     |-- http://192.168.1.20:3100 --------------------------------->|
  |                 |                     |                            |<--- /api/pairing/redeem ------|
  |                 |                     |<-- claim T as GW ----------|                              |
  |                 |                     |-- ok, device row --------->| mint credential (hash kept)   |
  |                 |                     |                            |--- {deviceId, credential} --->|
  |                 |                     |<-- heartbeat {terminals} --| (every 5 s while grants open) |
  |                 |<-- "Kasa 1: na mreži"|                           |                              |
  | logs in on till: PIN only ------------------------------------------------------------------------------>|
```

## 12. Phased delivery

Task numbers match `docs/plans/2026-10-19-wizard-onboarding.md`.

| Phase | Scope | Tasks |
|---|---|---|
| 0. Spikes | (A) Chrome kiosk on Android and Windows, Chrome ≥ 142: `https` start page → top-level navigation to `http://<lan>`, the start page's service worker working offline, localStorage on the LAN origin. (B) Gateway reverse proxy in front of cloud sessions: cookie rewrite, WebSocket upgrade, origin check. Each spike's plan entry says which result changes which task. | 2 |
| 1. POS first run | Progress model; the location, stations, owner PIN (with the PIN-lookup foundation), menu copy and tables steps; the wizard UI and dashboard card; the two copy fixes. | 10 |
| 2. POS pairing rework | Grant and device schema; terminal codes bound to a gateway; the gateway claim; locate, announce and where endpoints; heartbeat in both directions; the gateway principal in cloud-api; PIN-only login; the gateway serving the apps plus the proxy; redeem-through; linking without the token; the revoked state and re-link guard; the start page; pos-web and kds-web on the gateway origin; the connect wizard with live status; revocation UI; offline "Dodaj uređaj"; migration of staging devices; NAS acceptance. | 21 (18 after three pairs were batched on 2026-10-24) |
| 3. Extract `@platform/onboarding` | Codes, credentials, grant contract plus conformance suite, step contract, publication, POS adoption, wizard primitives in `@platform/glass-ui`. | 6 |
| 4. Hotel hooks | Outline only, because the hotel repo has no code: spec addendum, the hosted `cloud` authority reference, the `pos_link` grant contract. | 3 |

Total: 42 tasks. Phases 1 and 2 can run in parallel after phase 0, except that Task 17 (PIN-only login) needs Task 4. Phase 3 starts once phase 2 is green, so the package is extracted from working code.

## 13. Decisions I made

1. The gateway is the origin for till and kitchen apps and proxies every cloud call. The reason is browser security in production, not taste.
2. Discovery: a cloud lookup keyed by the code (device codes) and a public-IP rendezvous (gateway link code). Fallbacks: the wizard's link and QR, the installer and sticker address, mDNS. The `https` start page, cached by a service worker, remembers the gateway, because an `http` LAN origin cannot be a PWA.
3. Codes are 8 characters, opaque, single-use, valid 10 minutes, and hash-only. Every code the owner types uses the same format. Gateway link codes shrink from 10 to 8 characters.
4. Redeem-through: the cloud is the only claim point. Gateways mint and verify terminal credentials. Terminals get no cloud credential. Their cloud rows carry `parent_device_id` and a NULL credential hash.
5. The POS grant is the existing `device_pairing_codes` table, extended, not a new table.
6. The kitchen screen pairs by code, picks a station once, and has no staff login. Its privileged actions need a manager PIN.
7. The admin token is removed from the normal flow. The link code authorises linking an unlinked gateway. The token stays as an optional diagnostic key.
8. Live status comes from an extended heartbeat with an adaptive cadence (5 s while grants are open, otherwise 45 s). Nothing calls the installation.
9. The first run creates the location, the three stations (Šank rather than the seed's "Piće"), the owner PIN, an optional sample menu copy, and tables. Each step is idempotent, through natural keys or a claim row.
10. **PIN uniqueness is tenant-wide**, through `pin_lookup` = HMAC(`PIN_LOOKUP_KEY`, `tenantId:pin`) with a unique index. That is stricter than the owner's "per location", because `employees.location_id` can be NULL (§6.1). Existing PINs cannot be back-filled (argon2 is one-way). Staging employees set their PIN again, and the till says so.
11. Re-linking never moves unsynced money events to another tenant. The claim carries `expectedTenantId`, so a mismatch is refused **without consuming the code**.
12. Ekavian everywhere. Only "Centralni admin" may contain "admin".
13. One package, `@platform/onboarding` (with `/pairing` and `/steps`). UI stays in `@platform/glass-ui`.

## 14. Owner decisions (answered 2026-10-19)

1. **The cloud may know each gateway's LAN address and public IP.** Discovery is fully automatic, and §4.1 is built as written.
2. **Every POS restaurant has a gateway.** Gateway-less POS is a non-goal (§10). The `cloud` authority exists only for hosted products.
3. **Till login is PIN-only on a paired till**, with PINs unique (§6.1; tenant-wide, see decision 10). The employee model and verify-pin change: Tasks 4, 17 and 25.
