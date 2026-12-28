import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { generateTotp } from '../../admin-api/src/operators/totp';
import { seedSampleFleet } from '../../admin-api/test/sample-fleet';
import { E2E_DATABASE_URL, E2E_OWNER } from './ports';

/**
 * Visual evidence for every screen of the Admin, not a behaviour test: signs in against the real stack with the
 * seed operator and saves one screenshot per screen, in light and dark, at 1280 and 390 px. Opt-in
 * (`E2E_SHOTS=<directory>`), so the normal suite is untouched. Run it ALONE
 * (`playwright test e2e/all-screens-shots.spec.ts`): it signs in with a TOTP code, and the operator-flow spec's
 * codes would collide with it inside the same 30-second step. Also writes `overflow.txt`: the pages that scroll
 * sideways at a width (a wide table scrolling inside its card does not count).
 */
const OUT = resolve('test-results/shots'); // scratch run: CI uploads test-results only when the run fails
test.skip(!OUT, 'set E2E_SHOTS=<output directory> to capture screenshots');

const SIZES = [
  { name: '1280', width: 1280, height: 800 },
  { name: '390', width: 390, height: 844 },
] as const;
const SCHEMES = ['light', 'dark'] as const;
const SCREENS: [string, string][] = [
  ['/dashboard', 'dashboard'],
  ['/clients', 'clients'],
  ['/products', 'products'],
  ['/installations', 'installations'],
  ['/fleet', 'fleet'],
  ['/releases', 'releases'],
  ['/crash-reports', 'crash-reports'],
  ['/invoices', 'invoices'],
  ['/payments', 'payments'],
  ['/bank-imports', 'bank-imports'],
  ['/keys', 'keys'],
  ['/mcp-keys', 'mcp-keys'],
  ['/operators', 'operators'],
  ['/outbox', 'outbox'],
  ['/audit', 'audit'],
  ['/settings', 'settings'],
  ['/demo-restorani', 'demo-restorani'],
];

async function settle(page: Page) {
  await page.waitForLoadState('networkidle').catch(() => undefined);
  // Entry animations and charts settle before the frame is taken.
  await page.waitForTimeout(900);
}

test('every screen, light and dark, wide and phone', async ({ page }) => {
  test.setTimeout(900_000);
  mkdirSync(OUT!, { recursive: true });
  const secret = process.env.E2E_OWNER_TOTP_SECRET;
  if (!secret) throw new Error('E2E_OWNER_TOTP_SECRET is not set: e2e/setup.ts did not run');
  const overflow: string[] = [];
  await new Promise((r) => setTimeout(r, 65_000)); // the earlier specs used the current TOTP steps

  for (const size of SIZES) {
    for (const scheme of SCHEMES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.goto('/login');
      await expect(page.getByRole('button', { name: 'Prijavi se' })).toBeVisible();
      await settle(page);
      await page.screenshot({ path: resolve(OUT!, `login-${size.name}-${scheme}.png`), fullPage: true });
    }
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/login');
  await page.getByLabel('E-pošta').fill(E2E_OWNER.email);
  await page.getByLabel('Lozinka').fill(E2E_OWNER.password);
  await page.getByLabel('Kod iz aplikacije').fill(generateTotp(secret, new Date()));
  await page.getByRole('button', { name: 'Prijavi se' }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  // A populated fleet, so lists show real rows; billing and bank screens show their honest empty state.
  await seedSampleFleet(E2E_DATABASE_URL);

  for (const size of SIZES) {
    for (const scheme of SCHEMES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      for (const [path, name] of SCREENS) {
        await page.goto(path);
        await expect(page.locator('main').first()).toBeVisible();
        await settle(page);
        await page.screenshot({ path: resolve(OUT!, `${name}-${size.name}-${scheme}.png`), fullPage: true });
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (wide > 0) overflow.push(`${name} ${size.name} ${scheme}: page is ${wide}px wider than the window`);
      }
    }
  }
  writeFileSync(resolve(OUT!, 'overflow.txt'), overflow.length ? overflow.join('\n') : 'no page scrolls sideways\n');
  expect(true, 'scratch run: fail on purpose so CI uploads test-results').toBe(false);
});
