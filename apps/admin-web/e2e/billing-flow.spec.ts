import { expect, test, type APIResponse } from '@playwright/test';
import { generateTotp } from '../../admin-api/src/operators/totp';
import { E2E_OWNER, E2E_PORTS } from './ports';

/**
 * Billing main path through the real stack (docs/billing.md): plan price, manual invoice, bank
 * statement line posted and allocated, two credit notes. Mail, PDF and SEF are Noop and the seller
 * is a fake one (see e2e/setup.ts). One login through the UI; every other call goes through the
 * BFF with that session, as the browser does.
 *
 * Money (RSD, minor units): plan 1.200,00 + 20 % VAT = 1.440,00 total.
 */

const API = `http://127.0.0.1:${E2E_PORTS.api}`;
const WEB = `http://localhost:${E2E_PORTS.web}`;
const STEP_MS = 30_000;
const NET = 120_000;
const TOTAL = 144_000;

// Same TOTP rules as operator-flow.spec.ts: one code per 30 s step, never reused (see there).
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

async function json(res: APIResponse, status: number): Promise<any> {
  expect(res.status(), await res.text()).toBe(status);
  return res.json();
}

const year = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Belgrade', year: 'numeric' }).format(new Date());
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Belgrade' }).format(new Date());
const DAY = 86_400_000;

test('billing: plan price to credited invoice', async ({ page, request }) => {
  const call = async (method: string, path: string, data?: unknown, totp?: string) =>
    page.request.fetch(`/api/admin/${path}`, {
      method,
      data,
      headers: { 'X-Admin-Web': '1', Origin: WEB, ...(totp ? { 'X-TOTP': totp } : {}) },
    });
  let productId = '';
  let clientId = '';
  let subscriptionId = '';
  let invoice: any;
  let paymentId = '';

  await test.step('login with TOTP', async () => {
    await page.goto('/login');
    await page.getByLabel('E-pošta').fill(E2E_OWNER.email);
    await page.getByLabel('Lozinka').fill(E2E_OWNER.password);
    await page.getByLabel('Kod iz aplikacije').fill(await freshTotp());
    await page.getByRole('button', { name: 'Prijavi se' }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  await test.step('client, product and manifest', async () => {
    clientId = (await json(await call('POST', 'clients', { name: 'Billing E2E Client', contactEmail: 'client@billing-e2e.test' }), 201)).id;
    productId = (await json(await call('POST', 'products', { key: 'e2e_billing', name: 'Billing E2E' }), 201)).id;
    const token = (await json(await call('POST', `products/${productId}/service-tokens`, { role: 'product_publisher', name: 'ci' }, await freshTotp()), 201)).token;
    const manifest = {
      version: '1.0.0',
      modules: [
        { key: 'hotel.core', name: 'Osnova', depends_on: [], core: true, remote_toggle: false, required_by_profile: [] },
        { key: 'hotel.reception', name: 'Recepcija', depends_on: ['hotel.core'], core: false, remote_toggle: false, required_by_profile: [] },
      ],
      limit_types: [{ key: 'rooms', name: 'Sobe', unit: 'rooms' }],
      metric_types: [],
      expiry_modes: ['hard_lock', 'safe_mode'],
    };
    await json(await request.post(`${API}/v1/products/e2e_billing/manifests`, { headers: { Authorization: `Bearer ${token}` }, data: manifest }), 201);
  });

  await test.step('plan price in the UI', async () => {
    await page.goto(`/products/${productId}`);
    await page.getByRole('button', { name: 'Novi plan' }).click();
    const form = page.locator('form').filter({ has: page.getByLabel('Probni dani') });
    await form.getByLabel('Naziv', { exact: true }).fill('Osnovni');
    await form.getByLabel('Cena').fill('1200,00');
    await form.getByLabel('Sobe (rooms)').fill('20');
    await form.getByRole('checkbox', { name: 'Recepcija' }).check();
    await form.getByRole('button', { name: 'Sačuvaj' }).click();
    await expect(form).toBeHidden();
    await expect(page.getByRole('cell', { name: 'Osnovni', exact: true })).toBeVisible();
    const plans = await json(await call('GET', `products/${productId}/plans`), 200);
    const plan = plans.items.find((p: any) => p.name === 'Osnovni');
    expect(plan).toMatchObject({ priceMinor: NET, currency: 'RSD', period: 'month' });
    const sub = await json(
      await call('POST', `clients/${clientId}/subscriptions`, {
        planId: plan.id,
        status: 'active',
        currentPeriodStart: new Date(Date.now() - 20 * DAY).toISOString(),
        currentPeriodEnd: new Date(Date.now() + 10 * DAY).toISOString(),
      }),
      201,
    );
    subscriptionId = sub.id;
  });

  await test.step('issue the invoice by hand', async () => {
    invoice = await json(await call('POST', 'invoices', { subscriptionId, mode: 'next' }), 201);
    expect(invoice.number).toMatch(new RegExp(`^${year}-\\d{5}$`));
    expect(invoice).toMatchObject({ status: 'issued', netMinor: NET, vatMinor: TOTAL - NET, totalMinor: TOTAL, paidMinor: 0, currency: 'RSD', sefStatus: 'not_applicable' });
    expect(invoice.reference).toMatch(/^\d{17}$/);
    await page.goto(`/invoices/${invoice.id}`);
    await expect(page.getByRole('heading', { name: `Faktura ${invoice.number}` })).toBeVisible();
  });

  await test.step('bank line: suggested, posted as an unallocated payment, then allocated', async () => {
    const csv = `datum;iznos;valuta;uplatilac;poziv_na_broj;svrha;id_transakcije\n${today};1.440,00;RSD;Test Payer;97 ${invoice.reference};Uplata;E2E-TX-1\n`;
    const imp = await json(await call('POST', 'bank-imports', { filename: 'e2e.csv', content: csv }), 201);
    const lines = await json(await call('GET', `bank-imports/${imp.id}/lines`), 200);
    expect(lines.items).toHaveLength(1);
    const line = lines.items[0];
    expect(line).toMatchObject({ status: 'suggested', matchExact: true });
    expect(line.suggestedInvoice.id).toBe(invoice.id);

    const payment = await json(await call('POST', `bank-imports/${imp.id}/lines/${line.id}/post`, { clientId }), 201);
    paymentId = payment.id;
    expect(payment.creditMinor).toBe(TOTAL);
    expect((await json(await call('GET', `invoices/${invoice.id}`), 200)).status).toBe('issued');

    await json(await call('POST', `payments/${paymentId}/allocations`, { invoiceId: invoice.id, amountMinor: TOTAL }), 201);
    expect(await json(await call('GET', `invoices/${invoice.id}`), 200)).toMatchObject({ status: 'paid', paidMinor: TOTAL });
  });

  await test.step('credit notes: partial keeps it paid, the rest makes it credited', async () => {
    const first = await json(await call('POST', `invoices/${invoice.id}/credit-notes`, { amountMinor: 24_000, reason: 'E2E popust' }, await freshTotp()), 201);
    expect(first.number).toMatch(new RegExp(`^${year}-K\\d{5}$`));
    expect(first).toMatchObject({ amountMinor: 24_000, invoiceId: invoice.id, sefStatus: 'not_applicable' });
    expect(await json(await call('GET', `invoices/${invoice.id}`), 200)).toMatchObject({ status: 'paid', creditedMinor: 24_000 });

    const second = await json(await call('POST', `invoices/${invoice.id}/credit-notes`, { amountMinor: TOTAL - 24_000, reason: 'E2E storno' }, await freshTotp()), 201);
    // Gapless own series: the next note is the next number.
    expect(Number(second.number.slice(-5))).toBe(Number(first.number.slice(-5)) + 1);
    const detail = await json(await call('GET', `invoices/${invoice.id}`), 200);
    expect(detail).toMatchObject({ status: 'credited', creditedMinor: TOTAL });
    expect(detail.creditNotes.map((n: any) => n.number)).toEqual([first.number, second.number]);

    await page.goto(`/invoices/${invoice.id}`);
    const table = page.getByRole('table', { name: 'Knjižna odobrenja fakture' });
    await expect(table.getByRole('row').nth(1)).toContainText(first.number);
    await expect(table.getByRole('row').nth(2)).toContainText(second.number);
  });

  // The next spec (operator-flow) logs in with a fresh code too: leave the step this one used behind us.
  await test.step('let the TOTP step pass', async () => {
    const wait = (lastStep + 1) * STEP_MS + 500 - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
  });
});
