import { expect, test, type Page } from '@playwright/test';
import { generateKeyPairSync } from 'node:crypto';
// The API's own RFC 6238 implementation, so the test and the server cannot disagree on the algorithm.
import { generateTotp } from '../../admin-api/src/operators/totp';
import { E2E_OWNER, E2E_PORTS } from './ports';

/**
 * Spec §16: the whole operator flow through the real UI, the real admin-api
 * and the real outbox worker. Only the two steps that are not operator work
 * go straight to the API: publishing a manifest (a product's CI does that with
 * its service token) and activating an installation (the installed software
 * does that with its own key pair).
 */

const API = `http://127.0.0.1:${E2E_PORTS.api}`;
const STEP_MS = 30_000;

// admin-api records the newest TOTP step each operator used (totp_last_step)
// and refuses any code whose step is not newer, for login and for every
// fresh-TOTP action alike. It accepts the current step and one either side.
// So each code is taken from the oldest step that is both unused and still
// acceptable: usually now, else the next step (accepted early as "+1"), and
// only when even that is used do we wait for the clock to move. This keeps
// three consecutive TOTP actions from flaking without sleeping blindly.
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
    // Wake one second into the step that makes `step` acceptable as "+1".
    await new Promise((r) => setTimeout(r, (step - 1) * STEP_MS + 1000 - Date.now()));
  }
}

async function confirmWithTotp(page: Page, title: string): Promise<void> {
  const dialog = page.getByRole('dialog', { name: title });
  await dialog.getByLabel('Kod iz aplikacije za autentifikaciju').fill(await freshTotp());
  await dialog.getByRole('button', { name: 'Potvrdi' }).click();
  await expect(dialog).toBeHidden();
}

const manifest = {
  version: '1.0.0',
  modules: [
    { key: 'hotel.core', name: 'Osnova', depends_on: [], core: true, remote_toggle: false, required_by_profile: [] },
    { key: 'hotel.reception', name: 'Recepcija', depends_on: ['hotel.core'], core: false, remote_toggle: false, required_by_profile: [] },
    { key: 'hotel.website', name: 'Veb sajt', depends_on: ['hotel.core'], core: false, remote_toggle: true, required_by_profile: [] },
  ],
  limit_types: [{ key: 'rooms', name: 'Sobe', unit: 'rooms' }],
  metric_types: [],
  expiry_modes: ['hard_lock', 'safe_mode'],
};

test('operator flow: login to a re-issued licence without the removed module', async ({ page, request }) => {
  let clientUrl = '';
  let subscriptionUrl = '';
  let serviceToken = '';
  let activationCode = '';
  let installationId = '';

  await test.step('prijava sa TOTP kodom', async () => {
    // Start at the bare address, as an operator typing the host would: the middleware sends a
    // signed-out visitor to /login?next=%2F, and after login "/" must land on the dashboard, not a 404.
    await page.goto('/');
    await expect(page).toHaveURL(/\/login\?next=%2F$/);
    await page.getByLabel('E-pošta').fill(E2E_OWNER.email);
    await page.getByLabel('Lozinka').fill(E2E_OWNER.password);
    await page.getByLabel('Kod iz aplikacije').fill(await freshTotp());
    await page.getByRole('button', { name: 'Prijavi se' }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  await test.step('prva rotacija ključa', async () => {
    await page.goto('/keys');
    await page.getByRole('button', { name: 'Rotiraj ključ' }).click();
    await page.getByRole('dialog', { name: 'Rotacija ključa' }).getByRole('button', { name: 'Nastavi' }).click();
    await confirmWithTotp(page, 'Potvrda rotacije ključa');
    await expect(page.getByRole('status')).toContainText('Ključ je rotiran');
    await expect(page.getByRole('table', { name: 'Ključevi' }).getByRole('row')).toHaveCount(2);
  });

  await test.step('klijent', async () => {
    await page.goto('/clients');
    await page.getByRole('button', { name: 'Novi klijent' }).click();
    await page.getByLabel('Naziv', { exact: true }).fill('Hotel Panorama E2E');
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await page.getByRole('link', { name: 'Hotel Panorama E2E' }).click();
    await expect(page.getByRole('heading', { name: 'Hotel Panorama E2E' })).toBeVisible();
    clientUrl = page.url();
  });

  await test.step('proizvod i servisni token', async () => {
    await page.goto('/products');
    await page.getByRole('button', { name: 'Novi proizvod' }).click();
    await page.getByLabel('Ključ', { exact: true }).fill('e2e_hotel');
    await page.getByLabel('Naziv', { exact: true }).fill('Hotel E2E');
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await page.getByRole('link', { name: 'Hotel E2E' }).click();
    await expect(page.getByRole('heading', { name: 'Hotel E2E' })).toBeVisible();

    await page.getByRole('button', { name: 'Novi token' }).click();
    await page.getByLabel('Uloga').selectOption('product_publisher');
    await page.getByLabel('Naziv tokena').fill('ci');
    await page.getByRole('button', { name: 'Napravi token' }).click();
    await confirmWithTotp(page, 'Novi servisni token');
    const secret = page.getByRole('dialog', { name: 'Servisni token' });
    serviceToken = (await secret.locator('code').innerText()).trim();
    expect(serviceToken).toMatch(/^pk_[A-Za-z0-9_-]{43}$/);
    await secret.getByRole('button', { name: 'Zatvori' }).click();
    await expect(secret).toBeHidden();
  });

  await test.step('objava manifesta servisnim tokenom (kao CI proizvoda)', async () => {
    const res = await request.post(`${API}/v1/products/e2e_hotel/manifests`, {
      headers: { Authorization: `Bearer ${serviceToken}` },
      data: manifest,
    });
    expect(res.status(), await res.text()).toBe(201);
    await page.reload();
    // The catalogue card now lists the published modules (name followed by its key).
    await expect(page.getByRole('listitem').filter({ hasText: 'hotel.website' })).toContainText('Veb sajt');
  });

  await test.step('plan', async () => {
    await page.getByRole('button', { name: 'Novi plan' }).click();
    const form = page.locator('form').filter({ has: page.getByLabel('Probni dani') });
    await form.getByLabel('Naziv', { exact: true }).fill('Osnovni');
    await form.getByLabel('Cena').fill('1200,00');
    // A plan limit is a number or an explicit Neograničeno; empty is refused.
    await form.getByLabel('Sobe (rooms)').fill('20');
    await form.getByRole('checkbox', { name: 'Recepcija' }).check();
    await form.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(form).toBeHidden();
    await expect(page.getByRole('cell', { name: 'Osnovni', exact: true })).toBeVisible();
  });

  await test.step('pretplata sa dodatnim modulom', async () => {
    await page.goto(clientUrl);
    await page.getByRole('link', { name: 'Nova pretplata' }).click();
    await page.getByLabel('Proizvod').selectOption({ label: 'Hotel E2E' });
    await page.getByLabel('Plan').selectOption({ label: 'Osnovni' });
    await page.getByRole('switch', { name: 'Veb sajt' }).click();
    const preview = page.getByRole('region', { name: 'Pregled prava' });
    await expect(preview).toContainText('Pogođene instalacije: 0');
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(page).toHaveURL(/\/subscriptions\/[0-9a-f-]{36}$/);
    subscriptionUrl = page.url();
  });

  await test.step('instalacija: aktivacioni kod sa ekrana', async () => {
    await page.getByRole('button', { name: 'Nova instalacija' }).click();
    const dialog = page.getByRole('dialog', { name: 'Nova instalacija' });
    await dialog.getByLabel('Naziv').fill('Recepcija 1');
    await dialog.getByRole('button', { name: 'Napravi instalaciju' }).click();
    const secret = page.getByRole('dialog', { name: 'Aktivacioni kod' });
    // Shown grouped as XXXXX-XXXXX for reading aloud; the API takes the ten characters.
    activationCode = (await secret.locator('code').innerText()).replace(/[^A-Z0-9]/g, '');
    expect(activationCode).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
    await secret.getByRole('button', { name: 'Zatvori' }).click();
    await expect(secret).toBeHidden();
    await expect(page.getByRole('link', { name: 'Recepcija 1' })).toBeVisible();
  });

  await test.step('aktivacija sa generisanim Ed25519 parom', async () => {
    // What the installed software does: make its own key pair and send the
    // public half (raw 32 bytes, base64url, i.e. the JWK "x") with the code.
    const { publicKey } = generateKeyPairSync('ed25519');
    const x = publicKey.export({ format: 'jwk' }).x;
    const res = await request.post(`${API}/v1/installations/activate`, { data: { code: activationCode, publicKey: x } });
    expect(res.status(), await res.text()).toBe(200);
    installationId = (await res.json()).installationId;
    expect(installationId).toMatch(/^[0-9a-f-]{36}$/);
  });

  await test.step('isključenje dodatnog modula: pregled prikazuje uklanjanje', async () => {
    await page.goto(subscriptionUrl);
    const preview = page.getByRole('region', { name: 'Pregled prava' });
    await expect(preview).toContainText('Uklonjeni moduli: —');
    await page.getByRole('switch', { name: 'Veb sajt' }).click();
    await expect(preview).toContainText('Uklonjeni moduli: Veb sajt');
    await expect(preview).toContainText('Pogođene instalacije: 1');
    await page.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Pretplata je sačuvana.' })).toBeVisible();
  });

  await test.step('posle obrade reda: nova revizija licence bez modula', async () => {
    await page.goto(`/installations/${installationId}`);
    const table = page.getByRole('table', { name: 'Licence' });
    // Revision 1 came from activation and carries the extra module.
    await expect(table.getByRole('row').filter({ has: page.getByRole('cell', { name: '1', exact: true }) })).toContainText('hotel.website');
    // The worker re-issues asynchronously; reload until the newest revision is there.
    await expect(async () => {
      await page.reload();
      const newest = table.getByRole('row').nth(1);
      const revision = Number(await newest.getByRole('cell').first().innerText());
      expect(revision).toBeGreaterThan(1);
      await expect(newest).toContainText('hotel.reception', { timeout: 1000 });
      await expect(newest).not.toContainText('hotel.website', { timeout: 1000 });
    }).toPass({ timeout: 60_000, intervals: [500, 1000, 2000] });
  });

  // The next spec (owner-daily-flow) logs in with a fresh code too: leave the step this one used behind us.
  await test.step('let the TOTP step pass', async () => {
    const wait = (lastStep + 1) * STEP_MS + 500 - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
  });
});
