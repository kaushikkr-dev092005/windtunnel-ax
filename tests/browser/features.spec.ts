/**
 * Browser tests for: Test this sentence + divergence view, the public replayable link, bring-your-own contract, and PR checks.
 * Uses SIMULATED scripted agents, so it needs no credentials and costs nothing.
 */
import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';

mkdirSync('.screens', { recursive: true });

test('test this sentence → where they diverged → public link → run again, in a fresh browser', async ({ page, browser }) => {
  // Owner path (the lab): authoring is behind the admin token on a production deployment, open in local mode.
  const seeded = (await (await page.request.post('/api/demo/seed')).json()) as { workspaceId: string; versionId: string };
  await page.goto(`/app/p/${seeded.workspaceId}/experiment/new?version=${seeded.versionId}`);

  // The builder starts from the stale customer endpoint, with one editable replacement.
  await expect(page.getByRole('heading', { name: 'Test this sentence' })).toBeVisible();
  await expect(page.getByLabel('Original text')).toContainText('/v1/clients/{id}');
  const replacement = page.getByLabel('One replacement (editable)');
  await expect(replacement).toHaveValue(/\/v1\/customers\/\{id\}/);
  await replacement.fill((await replacement.inputValue()).replace('Retrieves a single customer by id.', 'Retrieves a single customer by id (edited).'));
  await page.screenshot({ path: '.screens/10-test-sentence.png', fullPage: true });
  await page.getByRole('button', { name: 'Run the experiment' }).click();

  // Results with attempt counts, and the divergence view opened on the first difference.
  await expect(page.getByText('The replacement helped.')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText('0 of 3 attempts').first()).toBeVisible();
  await expect(page.getByText('3 of 3 attempts').first()).toBeVisible();
  const panel = page.getByRole('region', { name: 'Where the agents diverged' });
  await expect(panel).toBeVisible();
  await expect(panel.getByText('first differing request').first()).toBeVisible();
  await expect(panel.getByText('/v1/clients/cus_007').first()).toBeVisible();
  const follower = page.getByRole('row', { name: /Doc-follower/ }).getByRole('button', { name: 'Show me where they diverged' });
  if (await follower.getAttribute('aria-expanded') !== 'true') await follower.click();
  await expect(panel.getByText('The agent did not complete the task.')).toBeVisible();
  await expect(panel.getByText('The agent completed the task.')).toBeVisible();
  await page.screenshot({ path: '.screens/11-divergence.png', fullPage: true });

  // The explorer row shows an outcome that a final score alone would hide: same result, fewer requests.
  await page.getByRole('row', { name: /Doc-explorer/ }).getByRole('button', { name: 'Show me where they diverged' }).click();
  await expect(panel.getByText(/Both completed, but the original needed 1 more API request/)).toBeVisible();

  // Public link
  await page.getByRole('button', { name: 'Create public link' }).click();
  const link = await page.getByLabel('Public link').inputValue();
  expect(link).toMatch(/\/x\/[A-Za-z0-9_-]{16,}$/);

  // A fresh browser: no storage, no admin token.
  const ctx = await browser.newContext({ baseURL: new URL(link).origin });
  const visitor = await ctx.newPage();
  await visitor.goto(link);
  await expect(visitor.getByText('read-only public link')).toBeVisible();
  await expect(visitor.getByText('The replacement helped.')).toBeVisible();
  await expect(visitor.getByRole('region', { name: 'Where the agents diverged' })).toBeVisible();
  await expect(visitor.getByText('Recorded results')).toBeVisible();
  await expect(visitor.getByText('Replays left')).toBeVisible();
  await expect(visitor.getByText('3', { exact: true }).first()).toBeVisible();
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await visitor.getByRole('button', { name: 'Copy evidence for a docs PR' }).click();
  const markdown = await visitor.evaluate(() => navigator.clipboard.readText());
  for (const text of [link, '/v1/clients', '/v1/customers', 'first differing request', 'Original: 0/3 passed', 'Replacement: 3/3 passed']) expect(markdown).toContain(text);
  await visitor.screenshot({ path: '.screens/12-public.png', fullPage: true });
  await visitor.getByRole('button', { name: 'Run again' }).click();
  await expect(visitor.getByText('4 of 4 attempts').first()).toBeVisible({ timeout: 60_000 });
  await expect(visitor.getByText('0 of 4 attempts').first()).toBeVisible();
  await ctx.close();
});

test('bring your own contract: weather API findings come from the weather contract, then run against the local sandbox', async ({ page }) => {
  await page.goto('/app/contract');
  await page.getByRole('button', { name: 'Load weather example' }).click();
  await page.getByRole('button', { name: 'Find GET operations' }).click();
  await expect(page.getByRole('radio', { name: /GET \/forecast\/\{city\}/ })).toBeChecked();
  await page.screenshot({ path: '.screens/13-contract.png', fullPage: true });
  await page.getByRole('button', { name: 'Create project with this contract' }).click();
  const created = page.getByRole('status').filter({ hasText: 'Project created' });
  await expect(created).toContainText('3 documentation findings');
  await expect(created).toContainText('GET /v1/forecast/{city}');
  await expect(created).toContainText('X-Skyline-Key');
  await expect(created).not.toContainText(/acmepay|customers|payments/i);
  await created.getByRole('button', { name: 'Run an evaluation' }).click();
  await expect(page.getByText('Get the 3-day forecast for Lisbon').first()).toBeVisible();
  await page.getByRole('button', { name: 'Create run' }).click();
  await expect(page.getByRole('link', { name: 'Open results' }).first()).toBeVisible({ timeout: 90_000 });
  await page.getByRole('link', { name: 'Open results' }).first().click();
  await expect(page.getByRole('button', { name: /doc-follower custom-task: Fail/ })).toBeVisible();
});

test('documentation PR check reports a recovery and a regression with the changed lines', async ({ page, request }) => {
  const seed = await (await request.post('/api/demo/seed')).json();
  await page.goto(`/app/p/${seed.workspaceId}/pr-check`);
  await page.getByRole('button', { name: 'Load example PR' }).click();
  await expect(page.getByText('docs: tidy customer and payment endpoint references')).toBeVisible();
  await page.getByRole('button', { name: 'Check this PR' }).click();
  await expect(page.getByText('Some tasks improved and some regressed.')).toBeVisible({ timeout: 90_000 });
  const table = page.getByRole('table').last();
  await expect(table).toContainText('Regressed');
  await expect(table).toContainText('Improved');
  await expect(page.getByText(/acmepay-docs\.md:\d+/).first()).toBeVisible();
  await page.screenshot({ path: '.screens/14-pr-check.png', fullPage: true });
});

for (const width of [390, 768, 1440]) {
  test(`contract workspace at ${width}px keeps the inputs, navigation and evidence usable`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/app/contract');
    const create = page.getByRole('button', { name: 'Create project with this contract' });
    const overview = page.getByRole('complementary', { name: 'Test overview' });
    await expect(create).toBeDisabled();
    await expect(page.getByLabel('API name (optional)')).toBeInViewport();
    if (width < 1000) {
      await page.getByRole('button', {name:'Navigation'}).click();
      await expect(page.getByRole('link', {name:'Bring your API'})).toHaveAttribute('aria-current', 'page');
      await page.getByRole('button', {name:'Navigation'}).click();
    }
    await page.getByLabel('OpenAPI file', {exact:true}).fill('invalid: [');
    await page.getByRole('button', {name:'Find GET operations'}).click();
    await expect(page.getByRole('alert')).toBeVisible();
    const endpoint = '/' + 'postal'.repeat(36);
    const filename = 'openapi-' + 'sample'.repeat(25) + '.json';
    await page.getByLabel('Upload OpenAPI file').setInputFiles({
      name: filename, mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ openapi:'3.0.3', paths:{ [endpoint]:{get:{responses:{}}} } })),
    });
    await page.getByRole('button', {name:'Find GET operations'}).click();
    await expect(page.getByRole('radio', {name: new RegExp(endpoint)})).toBeChecked();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', {name:'Load weather example'}).click();
    await expect(create).toBeEnabled();
    if (width === 390) {
      await expect(overview.getByRole('button')).toHaveAttribute('aria-expanded', 'true');
      await overview.getByRole('button').click();
      await expect(overview.getByText('Agent sees')).toBeHidden();
      await overview.getByRole('button').click();
    }
    await expect(overview).toContainText('GET /forecast/{city}');
    await expect(overview).toContainText('3-day forecast for Lisbon');
    await page.getByRole('button', {name:'Add field'}).click();
    await page.getByLabel('Answer field 3 name').fill('extra');
    await page.getByLabel('Answer field 3 path').fill('x'.repeat(180));
    await expect(overview).toContainText('x'.repeat(180));
    await page.getByRole('button', {name:'Remove answer field 3'}).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Answer field 3 name')).toHaveCount(0);
    await page.getByLabel('Example response', {exact:true}).fill(JSON.stringify({ large: 'a'.repeat(50000) }));
    await expect(overview).toContainText('Valid JSON');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({path: `.screens/contract-${width}.png`});
  });
}
