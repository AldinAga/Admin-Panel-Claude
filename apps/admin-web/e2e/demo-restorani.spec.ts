import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { generateTotp } from '../../admin-api/src/operators/totp';
import { E2E_OWNER, E2E_PORTS } from './ports';

/**
 * "Demo restorani" through the real admin-web and admin-api, against a stateful mock of the POS cloud-api
 * (e2e/fixtures/demo-cloud-api.ts, a state machine: create, list, reset, delete, 404 and 409 answers). The mock is
 * steered and inspected over HTTP, so a test can count the requests that really reached "cloud-api".
 *
 * One owner login through the UI shared by the tests below (serial). The file sits between billing-flow and
 * operator-flow, which also log in with a TOTP code, so it leaves its last step behind at the end (see afterAll).
 */

const MOCK = `http://127.0.0.1:${E2E_PORTS.demo}`;
const WEB = `http://localhost:${E2E_PORTS.web}`;
const STEP_MS = 30_000;
const SHOTS = process.env.E2E_SHOTS ? resolve(process.env.E2E_SHOTS) : null;

// Same TOTP rules as operator-flow.spec.ts: one code per 30 s step, never reused.
let lastStep = -1;
async function freshTotp(): Promise<string> {
  const secret = process.env.E2E_OWNER_TOTP_SECRET;
  if (!secret) throw new Error('E2E_OWNER_TOTP_SECRET is not set: e2e/setup.ts did not run');
  for (;;) {
    const current = Math.floor(Date.now() / STEP_MS);
    const step = Math.max(lastStep + 1, current);
    if (step <= current + 1) {
      lastStep = step;
      return generateTotp(secret, new Date(step * STEP_MS));
    }
    await new Promise((r) => setTimeout(r, (step - 1) * STEP_MS + 1000 - Date.now()));
  }
}

async function mock(path: string, body: unknown = {}): Promise<any> {
  const res = await fetch(`${MOCK}${path}`, { method: 'POST', body: JSON.stringify(body) });
  return res.json();
}
async function state(): Promise<{ creates: number; resets: number; deletes: number; listReads: number; lastOperator: string; tokenFailures: number; tenants: string[] }> {
  return (await fetch(`${MOCK}/__state`)).json() as any;
}

async function signIn(page: Page, email: string, password: string, totp: string) {
  await page.goto(`${WEB}/login`);
  await page.getByLabel('E-pošta').fill(email);
  await page.getByLabel('Lozinka').fill(password);
  await page.getByLabel('Kod iz aplikacije').fill(totp);
  await page.getByRole('button', { name: 'Prijavi se' }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
const nav = () => page.getByRole('navigation', { name: 'Glavna navigacija' });
const rowOf = (name: string) => page.getByRole('listitem').filter({ hasText: name });
const createButton = () => page.getByRole('button', { name: 'Napravi demo restoran' });

test.beforeAll(async ({ browser }) => {
  await mock('/__reset');
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: WEB });
  page = await context.newPage();
  await signIn(page, E2E_OWNER.email, E2E_OWNER.password, await freshTotp());
});

test.afterAll(async () => {
  // The next spec (operator-flow) logs in with a fresh code too: leave the step this one used behind us.
  const wait = (lastStep + 1) * STEP_MS + 500 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  await context.close();
});

test('the owner sees the menu item; the page starts empty and states what a demo does not send', async () => {
  await expect(nav().getByRole('link', { name: 'Demo restorani' })).toBeVisible();
  await nav().getByRole('link', { name: 'Demo restorani' }).click();
  await expect(page).toHaveURL(/\/demo-restorani$/);
  await expect(page.getByText('Nema demo restorana')).toBeVisible();
  await expect(createButton()).toBeEnabled();
  await expect(page.getByText('E-mail iz demoa je isključen', { exact: true })).toBeVisible();
  await expect(page.getByText('Push i webhook se u demou ne šalju.')).toBeVisible();
  await expect(page.getByText('Fiskal u demou nije potvrđen kao blokiran')).toBeVisible();
  await expect(page.getByText(/je blokiran/)).toHaveCount(0);
});

test('the page has the Nazad na vrh button once it is scrolled', async () => {
  await page.setViewportSize({ width: 1280, height: 300 });
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const back = page.getByRole('button', { name: 'Nazad na vrh' });
  await expect(back).toBeVisible();
  await back.click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.setViewportSize({ width: 1280, height: 900 });
});

// Owner standard: the button is at the bottom right, absent on the first screen, and a click returns to the top with
// focus on <main>. A phone window short enough to make this page long: the dock and the drawer button share the screen.
test('on a 390 px phone the Nazad na vrh button shows after scrolling, sits bottom right, and returns to the top', async () => {
  await page.setViewportSize({ width: 390, height: 360 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.getByRole('button', { name: 'Nazad na vrh' })).toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const back = page.getByRole('button', { name: 'Nazad na vrh' });
  await expect(back).toBeVisible();
  const box = await back.boundingBox();
  expect(box, 'the button has a box').not.toBeNull();
  expect(box!.x + box!.width, 'inside the window, near the right edge').toBeLessThanOrEqual(390);
  expect(box!.x + box!.width, 'near the right edge').toBeGreaterThan(390 - 40);
  expect(box!.y + box!.height, 'inside the window').toBeLessThanOrEqual(360);
  expect(box!.y, 'in the lower half').toBeGreaterThan(180);
  await back.click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator('main')).toBeFocused();
  await expect(page.getByRole('button', { name: 'Nazad na vrh' })).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 900 });
});

test('create shows the credentials once and leaves them nowhere afterwards', async () => {
  await page.getByLabel(/Naziv/).fill('Demo Konoba');
  await createButton().click();

  const panel = page.getByRole('dialog', { name: /Podaci za prijavu/ });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Ovo se prikazuje samo jednom');
  const password = await panel.getByLabel('Lozinka').inputValue();
  expect(password).toMatch(/^Lz-[0-9a-f]{12}$/);
  await expect(panel.getByLabel('Lozinka')).toHaveAttribute('autocomplete', 'off');
  const table = panel.getByRole('table', { name: 'Zaposleni' });
  await expect(table.getByRole('row')).toHaveCount(3);
  const pin = (await table.getByRole('row').nth(1).locator('[data-pin]').innerText()).trim();
  expect(pin).toMatch(/^\d{4}$/);

  await panel.getByRole('button', { name: 'Kopiraj lozinku' }).click();
  await expect(panel.getByRole('button', { name: 'Kopiraj lozinku' })).toHaveText('Kopirano');

  const leaks = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href + document.cookie);
  expect(leaks).not.toContain(password);
  expect(leaks).not.toContain(pin);

  await panel.getByRole('button', { name: 'Zatvori' }).click();
  await expect(panel).toBeHidden();
  // The password was in an input value, which toContainText never sees: check the values of every input too.
  expect(await page.locator('input').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))).not.toContain(password);
  await expect(page.locator('body')).not.toContainText(password);
  await expect(page.locator('body')).not.toContainText(pin);

  // The list is the server's truth: after a reload the demo is there, its credentials are not.
  await page.reload();
  const row = rowOf('Demo Konoba');
  await expect(row).toBeVisible();
  await expect(row.getByRole('status')).toHaveText('DEMO');
  await expect(row).toContainText('Poslednji reset:');
  await expect(row).toContainText('Napravljen:');
  await expect(page.locator('body')).not.toContainText(password);

  const seen = await state();
  expect(seen.lastOperator).toBe(E2E_OWNER.email);
  expect(seen.tokenFailures).toBe(0);
});

test('a double click on create sends exactly one request', async () => {
  await mock('/__config', { delayMs: 1500 });
  const before = (await state()).creates;
  await createButton().dblclick();
  await expect(page.getByRole('status').filter({ hasText: 'Pravljenje u toku...' })).toBeVisible();
  await expect(createButton()).toBeDisabled();
  const panel = page.getByRole('dialog', { name: /Podaci za prijavu/ });
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: 'Zatvori' }).click();
  expect((await state()).creates).toBe(before + 1);
  await mock('/__config', { delayMs: 0 });
});

test('reset asks first, starts on Odustani, and only then sends a request', async () => {
  const row = rowOf('Demo Konoba');
  const resetsBefore = (await state()).resets;
  await row.getByRole('button', { name: /^Resetuj/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Resetovati demo restoran?' });
  await expect(dialog).toContainText('Uparena kasa ostaje upareno.');
  await expect(dialog.getByRole('button', { name: 'Odustani' })).toBeFocused();

  await dialog.getByRole('button', { name: 'Odustani' }).click();
  await expect(dialog).toBeHidden();
  await expect(row.getByRole('button', { name: /^Resetuj/ })).toBeFocused();
  expect((await state()).resets).toBe(resetsBefore);

  await row.getByRole('button', { name: /^Resetuj/ }).click();
  await dialog.getByRole('button', { name: 'Resetuj', exact: true }).click();
  const panel = page.getByRole('dialog', { name: /Novi podaci za prijavu/ });
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel('Lozinka')).toHaveValue(/^Lz-/);
  expect((await state()).resets).toBe(resetsBefore + 1);
  await panel.getByRole('button', { name: 'Zatvori' }).click();
});

test('reset and delete of a row that stopped being a demo show the server message and re-read the list', async () => {
  await mock('/__seed', { name: 'Ghost Bistro', demo: false });
  await page.reload();
  const row = rowOf('Ghost Bistro');
  const reads = (await state()).listReads;

  await row.getByRole('button', { name: /^Resetuj/ }).click();
  await page.getByRole('dialog', { name: 'Resetovati demo restoran?' }).getByRole('button', { name: 'Resetuj', exact: true }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('Radnja nije dozvoljena za ovaj restoran.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(async () => (await state()).listReads).toBeGreaterThan(reads);

  await row.getByRole('button', { name: /^Obriši/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Obrisati demo restoran?' });
  await dialog.getByLabel(/Upišite naziv/).fill('Ghost Bistro');
  await dialog.getByRole('button', { name: 'Obriši', exact: true }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('Radnja nije dozvoljena za ovaj restoran.');
});

test('a demo another operator already deleted answers "više ne postoji" and leaves the list', async () => {
  const gone = await mock('/__seed', { name: 'Nestao Demo' });
  await page.reload();
  const row = rowOf('Nestao Demo');
  await expect(row).toBeVisible();
  await mock(`/__drop/${gone.id}`);

  await row.getByRole('button', { name: /^Resetuj/ }).click();
  await page.getByRole('dialog', { name: 'Resetovati demo restoran?' }).getByRole('button', { name: 'Resetuj', exact: true }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('Demo restoran više ne postoji.');
  await expect(row).toHaveCount(0);
});

test('delete needs the demo name typed in full, then removes exactly that demo', async () => {
  const row = rowOf('Demo Konoba');
  const deletesBefore = (await state()).deletes;
  await row.getByRole('button', { name: /^Obriši/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Obrisati demo restoran?' });
  await expect(dialog).toContainText('Briše se ceo demo, ne može da se vrati.');
  const confirm = dialog.getByRole('button', { name: 'Obriši', exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel(/Upišite naziv/).fill('Demo');
  await expect(confirm).toBeDisabled();
  expect((await state()).deletes).toBe(deletesBefore);

  await dialog.getByLabel(/Upišite naziv/).fill('Demo Konoba');
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Demo restoran je obrisan.' })).toBeVisible();
  await expect(row).toHaveCount(0);
  expect((await state()).deletes).toBe(deletesBefore + 1);
});

test('at the limit create is disabled and says why', async () => {
  const count = (await state()).tenants.length;
  await mock('/__config', { max: count });
  await page.reload();
  await expect(page.getByText(new RegExp(`Najveći broj demo restorana je ${count}`))).toBeVisible();
  await expect(createButton()).toBeDisabled();
  await mock('/__config', { max: 20 });
});

test('screenshots (opt-in, E2E_SHOTS=<directory>)', async () => {
  test.skip(!SHOTS, 'set E2E_SHOTS=<output directory> to capture screenshots');
  mkdirSync(SHOTS!, { recursive: true });
  const shot = async (name: string) => {
    await page.waitForTimeout(900);
    await page.screenshot({ path: resolve(SHOTS!, `${name}.png`) });
  };
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: width === 1280 ? 800 : 812 });
    await mock('/__reset');
    await page.goto(`${WEB}/demo-restorani`);
    await expect(page.getByText('Nema demo restorana')).toBeVisible();
    await shot(`demo-empty-${width}`);

    await page.getByLabel(/Naziv/).fill('Demo Konoba');
    await createButton().click();
    await expect(page.getByRole('dialog', { name: /Podaci za prijavu/ })).toBeVisible();
    await shot(`demo-credentials-${width}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Zatvori' }).click();

    await mock('/__seed', { name: 'Demo Pizzeria' });
    await page.reload();
    await expect(rowOf('Demo Pizzeria')).toBeVisible();
    await shot(`demo-list-${width}`);

    await rowOf('Demo Pizzeria').getByRole('button', { name: /^Resetuj/ }).click();
    await expect(page.getByRole('dialog', { name: 'Resetovati demo restoran?' })).toBeVisible();
    await shot(`demo-reset-dialog-${width}`);
    await page.getByRole('button', { name: 'Odustani' }).click();
  }
  await page.setViewportSize({ width: 1280, height: 900 });
});

test('an operator without the owner role has no menu item and the BFF refuses them', async ({ browser }) => {
  const res = await page.request.fetch(`${WEB}/api/admin/operators`, {
    method: 'POST',
    headers: { 'X-Admin-Web': '1', Origin: WEB, 'X-TOTP': await freshTotp() },
    data: { email: 'citalac@e2e.test', name: 'E2E Citalac', password: 'e2e-citalac-lozinka-1', roles: ['readonly'] }, // gitleaks:allow (throwaway e2e operator on the local test database)
  });
  expect(res.status(), await res.text()).toBe(201);
  const secret = new URL((await res.json()).otpauthUri).searchParams.get('secret')!;

  const other = await browser.newContext();
  try {
    const guest = await other.newPage();
    await signIn(guest, 'citalac@e2e.test', 'e2e-citalac-lozinka-1', generateTotp(secret, new Date()));
    await expect(guest.getByRole('navigation', { name: 'Glavna navigacija' }).getByRole('link', { name: 'Klijenti' })).toBeVisible();
    await expect(guest.getByRole('navigation', { name: 'Glavna navigacija' }).getByRole('link', { name: 'Demo restorani' })).toHaveCount(0);

    const before = await state();
    await guest.goto(`${WEB}/demo-restorani`);
    await expect(guest.getByText('Nemate dozvolu.')).toBeVisible();
    await expect(guest.getByRole('button', { name: 'Napravi demo restoran' })).toHaveCount(0);
    expect((await guest.request.get(`${WEB}/api/demo/tenants`)).status()).toBe(403);
    expect((await guest.request.get(`${WEB}/api/demo/config`)).status()).toBe(403);
    // Nothing reached cloud-api on their behalf.
    const after = await state();
    expect([after.listReads, after.creates, after.resets, after.deletes]).toEqual([before.listReads, before.creates, before.resets, before.deletes]);
  } finally {
    await other.close();
  }
});
