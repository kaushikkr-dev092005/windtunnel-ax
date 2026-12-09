/** Quality gates for the redesigned landing page: responsiveness, stability, accessibility basics and motion preferences. */
import { expect, test } from '@playwright/test';

const SIZES = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'tablet', width: 820, height: 1100 },
  { name: 'mobile', width: 390, height: 844 },
];

for (const s of SIZES) {
  test(`landing ${s.name}: no horizontal overflow, no console errors, landmarks present`, async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setViewportSize({ width: s.width, height: s.height });
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Your docs work for humans');
    const total = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < total; y += 700) {
      await page.evaluate((yy) => window.scrollTo(0, yy), y);
      await page.waitForTimeout(120);
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await expect(page.getByRole('banner')).toBeVisible();
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByRole('contentinfo')).toBeVisible();
    expect(await page.getByRole('heading', { level: 1 }).count()).toBe(1);
    // every SVG diagram has an accessible name
    for (const svg of await page.locator('svg[role="img"]').all()) expect((await svg.getAttribute('aria-labelledby')) ?? (await svg.getAttribute('aria-label'))).toBeTruthy();
    expect(errors).toEqual([]);
  });
}

test('landing: layout is stable while it loads and animates (CLS < 0.1)', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __cls: number }).__cls = 0;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!e.hadRecentInput) (window as unknown as { __cls: number }).__cls += e.value;
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.goto('/');
  await page.waitForTimeout(3500);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBeLessThan(0.1);
});

test('landing: reduced motion shows everything immediately and runs no loops', async ({ browser }) => {
  const ctx = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto('/');
  // reveal targets are visible without scrolling them into view
  await expect(page.getByRole('heading', { name: /What this measures/ })).toBeVisible({ timeout: 10_000 });
  const animated = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running' && (a as CSSAnimation).animationName).length);
  expect(animated).toBe(0);
  expect(await page.locator('.lp-iso .draw').first().evaluate((el) => getComputedStyle(el).strokeDashoffset)).toMatch(/^0/);
  // SMIL dots are not rendered at all
  expect(await page.locator('animateMotion').count()).toBe(0);
  await ctx.close();
});

test('landing: mobile menu opens as a full-screen dialog, closes with Escape, and links work', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open menu' }).click();
  const menu = page.getByRole('dialog', { name: 'Menu' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await page.getByRole('button', { name: 'Open menu' }).click();
  await menu.getByRole('link', { name: 'How it works' }).click();
  await expect(menu).toBeHidden();
  await expect(page.locator('#how')).toBeInViewport();
});

test('landing: keyboard users get a skip link and visible focus', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  const outline = await page.getByRole('link', { name: 'Skip to content' }).evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outline).not.toBe('none');
});

test('landing: the hero leads with the recorded comparisons and the free trial', async ({ page }) => {
  await page.goto('/');
  const links = page.locator('.ox-hero').getByRole('link');
  await expect(links.nth(0)).toHaveAccessibleName('See the six comparisons');
  await expect(links.nth(0)).toHaveAttribute('href', 'https://windtunnel-ax.netlify.app/x/h2rA0jiS7JU8W0mVydItScJN');
  await expect(links.nth(1)).toHaveAccessibleName('Try your own edit');
  await expect(links.nth(1)).toHaveAttribute('href', '/try');
  await expect(links.nth(2)).toHaveAccessibleName('Open authoring lab');
  await expect(links.nth(2)).toHaveAttribute('href', '/app');
});

test('landing: copy button puts the command on the clipboard', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await page.getByRole('button', { name: /Copy command/ }).click();
  await expect(page.getByRole('button', { name: /Copy command/ })).toContainText('copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('npm install && npm run dev');
});
