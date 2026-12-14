/**
 * Browser walkthrough of the AX verification features. Controlled and SIMULATED only: no credentials, no cost.
 */
import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';

mkdirSync('.screens', { recursive: true });

test('cold anonymous visit: the landing page shows a computed false pass next to a safe retry', async ({ page }) => {
  await page.goto('/');
  const panel = page.getByRole('region', { name: 'Can you trust this PASS?' }).or(page.locator('section, div').filter({ hasText: 'Can you trust this PASS?' }).first());
  await expect(page.getByText('Can you trust this PASS?').first()).toBeVisible();
  await expect(page.getByText(/One \$25\.00 payment for cus_003/)).toBeVisible();
  await expect(page.getByText(/2 records, \$50\.00 total, for cus_007/)).toBeVisible();
  await expect(page.getByText(/FALSE PASS: independently verified failure/)).toBeVisible();
  await expect(page.getByText(/verified pass/).first()).toBeVisible();
  await page.getByText('Can you trust this PASS?').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: '.screens/20-landing-false-pass.png' });
  void panel;
});

test('verification lab: seed, open a study, drill into evidence, replay with the keyboard', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto('/app/ax');
  await expect(page.getByRole('heading', { name: 'Can you trust this PASS?' })).toBeVisible();
  await page.getByRole('button', { name: /controlled demo/ }).click();
  await expect(page.getByRole('link', { name: /Documentation dependency map/ }).first()).toBeVisible({ timeout: 180_000 });
  await page.screenshot({ path: '.screens/21-ax-lab.png', fullPage: true });

  // F04 + F05: the 16-cell matrix, then the explorer's 404 → 401 → 200 replay.
  await page.getByRole('link', { name: /Documentation dependency map/ }).first().click();
  await expect(page.getByRole('table', { name: '16-cell matrix' })).toBeVisible();
  await expect(page.getByText('SIMULATED').first()).toBeVisible();
  const row = page.getByRole('table', { name: '16-cell matrix' }).getByRole('row').filter({ hasText: '404 → 401 → 200' }).first();
  await row.getByRole('button', { name: 'Inspect' }).click();
  const replay = page.getByRole('group', { name: /Replay/ });
  await expect(replay).toBeVisible();
  await replay.focus();
  await page.keyboard.press('ArrowRight');
  await expect(replay.getByText('Step 2 / 3')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(replay.getByText('Step 3 / 3')).toBeVisible();
  await expect(page.getByText('Independent verification').first()).toBeVisible();
  await page.screenshot({ path: '.screens/22-dependency-replay.png', fullPage: true });

  // F01: the false pass study, one click to the failed invariant.
  await page.goto('/app/ax');
  await page.getByRole('link', { name: /Controlled payment and weather cases/ }).first().click();
  await expect(page.getByText('Known false passes rejected')).toBeVisible();
  await expect(page.getByText('11 / 11')).toBeVisible();
  const fp = page.getByRole('table', { name: 'Controlled cases' }).getByRole('row').filter({ hasText: 'Two payments for the wrong customer' });
  await expect(fp.getByText('FALSE PASS')).toBeVisible();
  await fp.getByRole('button', { name: 'Inspect' }).click();
  await expect(page.getByText('Actually changed')).toBeVisible();
  await page.getByRole('button', { name: /Open request #1/ }).first().click();
  await page.getByRole('button', { name: 'First failed invariant' }).click();
  await expect(page.getByRole('group', { name: /Replay/ }).getByText(/Step 1 \/ 2/)).toBeVisible();
  await page.screenshot({ path: '.screens/23-false-pass.png', fullPage: true });

  // F11: tournament ranking and the human review action.
  await page.goto('/app/ax');
  await page.getByRole('link', { name: /^Repair tournament$/ }).first().click();
  await expect(page.getByRole('table', { name: 'Tournament ranking' })).toBeVisible();
  await expect(page.getByRole('table', { name: 'Tournament ranking' }).getByText(/regresses create-payment/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export patch' })).toBeVisible();
  await page.screenshot({ path: '.screens/24-tournament.png', fullPage: true });
});

test('narrow mobile layout of a study page has no horizontal overflow', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto('/app/ax');
  await page.getByRole('button', { name: /controlled demo/ }).click();
  await page.getByRole('link', { name: /Context budget/ }).first().click();
  await expect(page.getByRole('table', { name: 'Context series' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.screenshot({ path: '.screens/25-mobile-context.png', fullPage: true });
  await ctx.close();
});
