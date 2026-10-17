import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { generateTotp } from '../../admin-api/src/operators/totp';
import { seedSampleFleet } from '../../admin-api/test/sample-fleet';
import { E2E_DATABASE_URL, E2E_OWNER } from './ports';

/**
 * Visual evidence for the glass shell, not a behaviour test: it signs in against the real stack and saves
 * screenshots of the login screen, the dashboard, the drawer and two dialogs in light and dark at desktop and
 * phone width. Opt-in (`E2E_SHOTS=<directory>`) so the normal suite stays as fast as it was; run it ALONE
 * (`playwright test e2e/shell-screenshots.spec.ts`), because it signs in with a TOTP code and the operator-flow
 * spec's codes would collide with it inside the same 30-second step.
 */
const OUT = process.env.E2E_SHOTS ? resolve(process.env.E2E_SHOTS) : null;
test.skip(!OUT, 'set E2E_SHOTS=<output directory> to capture screenshots');

const SIZES = [
  { name: '1440', width: 1440, height: 900 },
  { name: '375', width: 375, height: 812 },
] as const;
const SCHEMES = ['light', 'dark'] as const;

// The dashboard is taller than the viewport; its shots capture the whole page so the lower cards are evidenced too.
async function shot(page: Page, name: string, fullPage = false) {
  // Let the entry animations (page fade, dialog) and the spring settle before the frame is taken.
  await page.waitForTimeout(900);
  await page.screenshot({ path: resolve(OUT!, `${name}.png`), fullPage });
}

test('shell screenshots', async ({ page }) => {
  mkdirSync(OUT!, { recursive: true });
  const secret = process.env.E2E_OWNER_TOTP_SECRET;
  if (!secret) throw new Error('E2E_OWNER_TOTP_SECRET is not set: e2e/setup.ts did not run');

  // Login screen first (signed out).
  for (const size of SIZES) {
    for (const scheme of SCHEMES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.goto('/login');
      await expect(page.getByRole('button', { name: 'Prijavi se' })).toBeVisible();
      await shot(page, `login-${size.name}-${scheme}`);
    }
  }

  // The code must be for a step this operator has not used yet; the database is fresh, so the current step is fine.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/login');
  await page.getByLabel('E-pošta').fill(E2E_OWNER.email);
  await page.getByLabel('Lozinka').fill(E2E_OWNER.password);
  await page.getByLabel('Kod iz aplikacije').fill(generateTotp(secret, new Date()));
  await page.getByRole('button', { name: 'Prijavi se' }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  // The brand-new system first: no clients, products or subscriptions, so every chart must say "Još nema podataka".
  for (const size of SIZES) {
    for (const scheme of SCHEMES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.goto('/dashboard');
      await expect(page.getByText('Još nema podataka').first()).toBeVisible();
      await shot(page, `dashboard-empty-${size.name}-${scheme}`, true);
    }
  }

  // Then a populated fleet written straight to the database, so the dashboard shows real rows and real trends.
  await seedSampleFleet(E2E_DATABASE_URL);

  for (const size of SIZES) {
    for (const scheme of SCHEMES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });

      await page.goto('/dashboard');
      await expect(page.getByTestId('topbar-title')).toHaveText('Kontrolna tabla');
      await expect(page.getByRole('img', { name: /Pretplate po proizvodu/ })).toBeVisible();
      await expect(page.getByText('Picerija Dorćol').first()).toBeVisible();
      await shot(page, `dashboard-${size.name}-${scheme}`, true);

      await page.goto('/clients');
      await expect(page.getByRole('navigation', { name: 'Brze akcije' })).toBeVisible();
      await shot(page, `clients-${size.name}-${scheme}`);

      if (size.width <= 900) {
        await page.getByRole('button', { name: 'Meni' }).click();
        await expect(page.getByRole('button', { name: 'Meni' })).toHaveAttribute('aria-expanded', 'true');
        await shot(page, `drawer-${size.name}-${scheme}`);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('button', { name: 'Meni' })).toHaveAttribute('aria-expanded', 'false');
      }

      // Two dialogs, neither confirmed: the key-rotation question, then the TOTP step it leads to.
      await page.goto('/keys');
      await page.getByRole('button', { name: 'Rotiraj ključ' }).click();
      const dialog = page.getByRole('dialog', { name: 'Rotacija ključa' });
      await expect(dialog).toBeVisible();
      await shot(page, `dialog-confirm-${size.name}-${scheme}`);
      await dialog.getByRole('button', { name: 'Nastavi' }).click();
      await expect(page.getByRole('dialog', { name: 'Potvrda rotacije ključa' })).toBeVisible();
      await shot(page, `dialog-totp-${size.name}-${scheme}`);
      await page.getByRole('dialog', { name: 'Potvrda rotacije ključa' }).getByRole('button', { name: 'Otkaži' }).click();
    }
  }
});
