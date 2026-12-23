import { mkdirSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { generateTotp } from '../../admin-api/src/operators/totp';
import { E2E_OWNER, E2E_PORTS } from './ports';

/**
 * The owner's day-to-day licence flow, end to end through the real UI, admin-api and worker:
 * new client, subscription on a plan with modules and limits, licence issued, extension, hard-lock
 * (suspended subscription), owner invite, expired licence. At every step the test also checks the
 * Serbian message an operator reads (success, error, empty state) and that a "next action" is on screen.
 *
 * Screenshots (1280 px wide, light and dark) go to E2E_SHOTS when set, else to the test output folder.
 * Codes, tokens and password fields are painted over (see `shoot`); only fake seed data is on screen.
 * docs/owner-daily-flow.md describes the flow for the owner.
 */

const API = `http://127.0.0.1:${E2E_PORTS.api}`;
const STEP_MS = 30_000;
const DAY = 86_400_000;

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

async function confirmWithTotp(page: Page, title: string): Promise<void> {
  const dialog = page.getByRole('dialog', { name: title });
  await dialog.getByLabel('Kod iz aplikacije za autentifikaciju').fill(await freshTotp());
  await dialog.getByRole('button', { name: 'Potvrdi' }).click();
  await expect(dialog).toBeHidden();
}

let outDir = '';
/** One screenshot per theme of the current screen; secrets (codes, passwords, TOTP fields) are masked. */
async function shoot(page: Page, name: string, fullPage = false): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    // The panel defaults to light whatever the OS says, so the theme is applied the way ThemeProvider does (class + data-theme).
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.evaluate((s) => {
      const root = document.documentElement;
      root.classList.toggle('dark', s === 'dark');
      root.setAttribute('data-theme', s);
      root.style.colorScheme = s;
    }, scheme);
    await page.waitForTimeout(600);
    const mask: Locator[] = [
      page.locator('code, input[type="password"], input[autocomplete="one-time-code"]'),
      page.getByLabel(/Kod iz aplikacije/),
    ];
    await page.screenshot({ path: resolve(outDir, `${name}-${scheme}.png`), fullPage, mask, maskColor: '#8a8f98' });
  }
}

const plusDays = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);

const manifest = {
  version: '1.0.0',
  modules: [
    { key: 'resto.core', name: 'Osnova', depends_on: [], core: true, remote_toggle: false, required_by_profile: [] },
    { key: 'resto.orders', name: 'Porudžbine', depends_on: ['resto.core'], core: false, remote_toggle: false, required_by_profile: [] },
    { key: 'resto.kitchen', name: 'Kuhinjski ekran', depends_on: ['resto.core'], core: false, remote_toggle: true, required_by_profile: [] },
  ],
  limit_types: [{ key: 'tables', name: 'Stolovi', unit: 'tables' }],
  metric_types: [],
  expiry_modes: ['hard_lock', 'safe_mode'],
};

test('owner daily flow: new client to expired licence and back', async ({ page, request }, testInfo) => {
  test.setTimeout(480_000);
  outDir = process.env.E2E_SHOTS ? resolve(process.env.E2E_SHOTS) : testInfo.outputPath('uputstvo-licence');
  mkdirSync(outDir, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 1100 });

  let productUrl = '';
  let clientUrl = '';
  let subscriptionUrl = '';
  let installationUrl = '';
  let serviceToken = '';

  // The last licence revision this test has seen; each subscription save must produce a newer one.
  let lastRev = 0;
  // The newest licence row, once its revision is above `lastRev` and it satisfies `check` (the worker re-issues asynchronously).
  async function newestLicence(check: (row: Locator) => Promise<void>): Promise<void> {
    await page.goto(installationUrl);
    const table = page.getByRole('table', { name: 'Licence' });
    await expect(async () => {
      await page.reload();
      const newest = table.getByRole('row').nth(1);
      const revision = Number(await newest.getByRole('cell').first().innerText());
      expect(revision).toBeGreaterThan(lastRev);
      await check(newest);
      lastRev = revision;
    }).toPass({ timeout: 60_000, intervals: [500, 1000, 2000] });
  }

  await test.step('01 prijava', async () => {
    await page.goto('/login');
    await expect(page.getByRole('button', { name: 'Prijavi se' })).toBeVisible();
    await shoot(page, '01-prijava', false);
    await page.getByLabel('E-pošta').fill(E2E_OWNER.email);
    await page.getByLabel('Lozinka').fill(E2E_OWNER.password);
    await page.getByLabel('Kod iz aplikacije').fill(await freshTotp());
    await page.getByRole('button', { name: 'Prijavi se' }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  await test.step('02 proizvod: prazna stanja i objašnjenje režima isteka', async () => {
    await page.goto('/products');
    await page.getByRole('button', { name: 'Novi proizvod' }).click();
    await page.getByLabel('Ključ', { exact: true }).fill('e2e_resto');
    await page.getByLabel('Naziv', { exact: true }).fill('Restoran Test');
    // The hint under the expiry mode says what "Zaključavanje" does and how it is lifted.
    await expect(page.getByText('Zaključavanje: kad licenca istekne')).toBeVisible();
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await page.getByRole('link', { name: 'Restoran Test' }).click();
    await expect(page.getByRole('heading', { name: 'Restoran Test' })).toBeVisible();
    productUrl = page.url();
    await expect(page.getByText('Manifest još nije objavljen.')).toContainText('servisnim tokenom');
    await expect(page.getByText('Proizvod nema planova.')).toContainText('Novi plan');
    await expect(page.getByText('Zaključavanje: kad licenca istekne')).toBeVisible();
    await shoot(page, '02-proizvod-prazna-stanja');
  });

  await test.step('03 novi klijent: prazno stanje pretplata, pa ćorsokak bez plana', async () => {
    await page.goto('/clients');
    await page.getByRole('button', { name: 'Novi klijent' }).click();
    await page.getByLabel('Naziv', { exact: true }).fill('Restoran Test Dorćol');
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await page.getByRole('link', { name: 'Restoran Test Dorćol' }).click();
    await expect(page.getByRole('heading', { name: 'Restoran Test Dorćol' })).toBeVisible();
    clientUrl = page.url();
    await expect(page.getByText('Klijent nema pretplata.')).toContainText('Nova pretplata');
    await shoot(page, '03-novi-klijent');

    // No plan yet: the form is not offered; the page says where to make one.
    await page.getByRole('link', { name: 'Nova pretplata' }).click();
    await page.getByLabel('Proizvod').selectOption({ label: 'Restoran Test' });
    await expect(page.getByRole('note').filter({ hasText: 'nema aktivnih planova' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Napravite plan na stranici proizvoda' })).toBeVisible();
  });

  await test.step('servisni token i manifest (kao CI proizvoda)', async () => {
    await page.goto(productUrl);
    await page.getByRole('button', { name: 'Novi token' }).click();
    await page.getByLabel('Uloga').selectOption('product_publisher');
    await page.getByLabel('Naziv tokena').fill('ci');
    await page.getByRole('button', { name: 'Napravi token' }).click();
    await confirmWithTotp(page, 'Novi servisni token');
    const secret = page.getByRole('dialog', { name: 'Servisni token' });
    serviceToken = (await secret.locator('code').innerText()).trim();
    await secret.getByRole('button', { name: 'Zatvori' }).click();
    const res = await request.post(`${API}/v1/products/e2e_resto/manifests`, {
      headers: { Authorization: `Bearer ${serviceToken}` },
      data: manifest,
    });
    expect(res.status(), await res.text()).toBe(201);
    await page.reload();
    await expect(page.getByRole('listitem').filter({ hasText: 'resto.kitchen' })).toContainText('Kuhinjski ekran');
  });

  await test.step('plan sa modulom i limitom', async () => {
    await page.getByRole('button', { name: 'Novi plan' }).click();
    const form = page.locator('form').filter({ has: page.getByLabel('Probni dani') });
    await form.getByLabel('Naziv', { exact: true }).fill('Standard');
    await form.getByLabel('Cena').fill('2400,00');
    await form.getByLabel('Stolovi (tables)').fill('20');
    await form.getByRole('checkbox', { name: 'Porudžbine' }).check();
    await form.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(form).toBeHidden();
    await expect(page.getByRole('cell', { name: 'Standard', exact: true })).toBeVisible();
  });

  await test.step('04 pretplata na plan sa dodatnim modulom i limitom', async () => {
    await page.goto(clientUrl);
    await page.getByRole('link', { name: 'Nova pretplata' }).click();
    await page.getByLabel('Proizvod').selectOption({ label: 'Restoran Test' });
    await page.getByLabel('Plan').selectOption({ label: 'Standard' });
    await page.getByRole('switch', { name: 'Kuhinjski ekran' }).click();
    await page.getByLabel('Stolovi (tables)', { exact: true }).fill('30');
    const preview = page.getByRole('region', { name: 'Pregled prava' });
    await expect(preview).toContainText('Kuhinjski ekran');
    await expect(preview).toContainText('Stolovi (tables): 30');
    await expect(preview).toContainText('Pogođene instalacije: 0');
    await shoot(page, '04-pretplata-moduli');
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(page).toHaveURL(/\/subscriptions\/[0-9a-f-]{36}$/);
    subscriptionUrl = page.url();
    // An active, in-date subscription carries no "Produži" notice.
    await expect(page.getByRole('button', { name: 'Produži', exact: true })).toHaveCount(0);
  });

  await test.step('05 izdavanje licence: instalacija i aktivacija', async () => {
    await page.getByRole('button', { name: 'Nova instalacija' }).click();
    const dialog = page.getByRole('dialog', { name: 'Nova instalacija' });
    await dialog.getByLabel('Naziv').fill('Kasa 1');
    await dialog.getByRole('button', { name: 'Napravi instalaciju' }).click();
    const secret = page.getByRole('dialog', { name: 'Aktivacioni kod' });
    const code = (await secret.locator('code').innerText()).replace(/[^A-Z0-9]/g, '');
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
    await secret.getByRole('button', { name: 'Zatvori' }).click();
    await page.getByRole('link', { name: 'Kasa 1' }).click();
    await expect(page.getByRole('heading', { name: 'Kasa 1' })).toBeVisible();
    installationUrl = page.url();
    // Before activation there is no licence, and the page says so.
    await expect(page.getByText('Instalacija još nema izdatih licenci.')).toBeVisible();

    const { publicKey } = generateKeyPairSync('ed25519');
    const res = await request.post(`${API}/v1/installations/activate`, {
      data: { code, publicKey: publicKey.export({ format: 'jwk' }).x },
    });
    expect(res.status(), await res.text()).toBe(200);

    await page.reload();
    const table = page.getByRole('table', { name: 'Licence' });
    const first = table.getByRole('row').nth(1);
    await expect(first).toContainText('resto.orders');
    await expect(first).toContainText('resto.kitchen');
    await expect(first).toContainText('Aktivna');
    lastRev = 1;
    await expect(page.getByRole('note', { name: 'Licenca ne važi' })).toHaveCount(0);
    await shoot(page, '05-licenca-izdata');
  });

  await test.step('06 produženje: novi kraj perioda, nova revizija licence', async () => {
    await page.goto(subscriptionUrl);
    await page.getByLabel('Kraj perioda').fill(plusDays(60));
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Pretplata je sačuvana.' })).toBeVisible();
    await shoot(page, '06-produzenje');
    await newestLicence(async (row) => {
      await expect(row).toContainText('Aktivna', { timeout: 1000 });
    });
    await shoot(page, '06-produzenje-licenca');
  });

  await test.step('07 hard-lock: suspendovana pretplata, licenca ne važi, jasna sledeća radnja', async () => {
    await page.goto(subscriptionUrl);
    await page.getByLabel('Status').selectOption('suspended');
    await page.getByLabel('Razlog (obavezno)').fill('E2E: neplaćena faktura');
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Pretplata je sačuvana.' })).toBeVisible();
    // Step 06 left 60 days of paid period, so the page offers "Vrati" (status only, end untouched), never "Produži".
    const notice = page.getByRole('note', { name: 'Pretplata je istekla' });
    await expect(notice).toContainText('Pretplata je suspendovana.');
    await expect(notice).toContainText('Vrati samo uključuje pretplatu ponovo');
    await expect(notice.getByRole('button', { name: 'Vrati' })).toBeVisible();
    await expect(notice.getByRole('button', { name: 'Produži', exact: true })).toHaveCount(0);
    await shoot(page, '07-hard-lock-pretplata');
    // The installation page says the licence no longer holds and links to the way out.
    await newestLicence(async (row) => {
      await expect(row).toContainText('Suspendovana', { timeout: 1000 });
    });
    const warn = page.getByRole('note', { name: 'Licenca ne važi' });
    await expect(warn).toContainText('Pretplata je suspendovana.');
    await expect(warn.getByRole('link', { name: 'Produži pretplatu' })).toBeVisible();
    await shoot(page, '07-hard-lock-instalacija');
  });

  await test.step('08 povratak posle hard-locka: Vrati, Sačuvaj, licenca ponovo važi', async () => {
    await page.getByRole('link', { name: 'Produži pretplatu' }).click();
    await expect(page).toHaveURL(subscriptionUrl);
    const endBefore = await page.getByLabel('Kraj perioda').inputValue();
    await page.getByRole('button', { name: 'Vrati' }).click();
    await expect(page.getByLabel('Status')).toHaveValue('active');
    // Vrati must not add a period on top of the remaining time.
    await expect(page.getByLabel('Kraj perioda')).toHaveValue(endBefore);
    await expect(page.getByRole('region', { name: 'Pregled prava' })).toContainText('Pogođene instalacije: 1');
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Pretplata je sačuvana.' })).toBeVisible();
    await expect(page.getByRole('note', { name: 'Pretplata je istekla' })).toHaveCount(0);
    await newestLicence(async (row) => {
      await expect(row).toContainText('Aktivna', { timeout: 1000 });
    });
    await expect(page.getByRole('note', { name: 'Licenca ne važi' })).toHaveCount(0);
    await shoot(page, '08-licenca-ponovo-vazi');
  });

  await test.step('09 pozivnica za vlasnika', async () => {
    await page.goto(subscriptionUrl);
    await page.getByRole('button', { name: 'Pozivnica za vlasnika' }).click();
    const dialog = page.getByRole('dialog', { name: 'Pozivnica za vlasnika' });
    // A wrong address is refused on the spot, in Serbian, without spending a TOTP code.
    await dialog.getByLabel('Email vlasnika').fill('nije-adresa');
    await dialog.getByRole('button', { name: 'Nastavi' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Unesite ispravnu email adresu.');
    await dialog.getByLabel('Email vlasnika').fill('vlasnik@restoran-test.example');
    await shoot(page, '09-pozivnica-adresa', false);
    await dialog.getByRole('button', { name: 'Nastavi' }).click();
    await confirmWithTotp(page, 'Potvrda pozivnice za vlasnika');
    const secret = page.getByRole('dialog', { name: 'Pozivnica za vlasnika' });
    await expect(secret.locator('code')).toHaveText(/^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/);
    await expect(secret).toContainText('važi 72 sata');
    await expect(secret).toContainText('Prethodna pozivnica za ovu pretplatu više ne važi.');
    await shoot(page, '09-pozivnica-kod', false);
    await secret.getByRole('button', { name: 'Zatvori' }).click();
    await expect(secret).toBeHidden();
  });

  await test.step('10 istekla licenca: period u prošlosti, Produži vraća pretplatu', async () => {
    await page.goto(subscriptionUrl);
    await page.getByLabel('Početak perioda').fill('2020-01-01');
    await page.getByLabel('Kraj perioda').fill('2020-02-01');
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Pretplata je sačuvana.' })).toBeVisible();
    // The sweep may already have moved it to "kasni plaćanje"; either way the notice and the button are there.
    const notice = page.getByRole('note', { name: 'Pretplata je istekla' });
    await expect(notice).toContainText(/Period pretplate je istekao 01\.02\.2020\.|Pretplata kasni sa plaćanjem\./);
    await shoot(page, '10-istekla-licenca-pretplata');

    await page.goto(installationUrl);
    await newestLicence(async (row) => {
      await expect(row).toBeVisible({ timeout: 1000 });
    });
    const warn = page.getByRole('note', { name: 'Licenca ne važi' });
    await expect(warn.getByRole('link', { name: 'Produži pretplatu' })).toBeVisible();
    await shoot(page, '10-istekla-licenca-instalacija');

    await warn.getByRole('link', { name: 'Produži pretplatu' }).click();
    await page.getByRole('button', { name: 'Produži', exact: true }).click();
    await expect(page.getByLabel('Kraj perioda')).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Pretplata je sačuvana.' })).toBeVisible();
    await expect(page.getByRole('note', { name: 'Pretplata je istekla' })).toHaveCount(0);
  });
});
