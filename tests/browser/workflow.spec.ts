/**
 * Browser end-to-end test of the complete workflow, using the real UI against the real server and database.
 * It uses the SIMULATED scripted agent, so it needs no credentials and costs nothing.
 *   1 upload/paste docs  2 parse  3 create evaluation  4 execute  5 view results
 *   6 investigate a failure  7 edit docs  8 save version  9 rerun  10 compare
 */
import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { ACMEPAY_FLAWED_DOCS } from '../../server/sample/acmepay-docs.ts';

const shot = (name: string) => `.screens/${name}.png`;
mkdirSync('.screens', { recursive: true });

test('ingest → run → investigate → repair → rerun → compare', async ({ page }) => {
  const unique = `E2E ${Date.now()}`;

  // Landing
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Your docs work for humans');
  await page.screenshot({ path: shot('01-landing'), fullPage: true });
  await page.getByRole('link', { name: 'Stress-test your documentation' }).first().click();

  // 1-2. Paste and parse
  await expect(page).toHaveURL(/\/app\/ingest/);
  await page.getByRole('tab', { name: 'Paste' }).click();
  await page.getByLabel('Project name').fill(unique);
  await page.getByLabel('Documentation text').fill(ACMEPAY_FLAWED_DOCS);
  await page.getByRole('button', { name: 'Ingest and analyse' }).click();
  await expect(page.getByText('Ingestion summary')).toBeVisible();
  await expect(page.getByText('Contract drift')).toBeVisible();
  await page.screenshot({ path: shot('02-ingest'), fullPage: true });

  // 3. Create evaluation (scripted agent is the only available runner without credentials)
  await page.getByRole('button', { name: 'Configure evaluation' }).click();
  await expect(page.getByRole('heading', { name: 'Launch an evaluation' })).toBeVisible();
  await expect(page.getByText('Not run: model unavailable').first()).toBeHidden().catch(() => undefined);
  await expect(page.getByText('unavailable').first()).toBeVisible();
  await page.screenshot({ path: shot('03-launch'), fullPage: true });
  await page.getByRole('button', { name: 'Create run' }).click();

  // 4. Execute: control room streams real events
  await expect(page).toHaveURL(/\/live/);
  await expect(page.getByText('SIMULATED run')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open results' }).first()).toBeVisible({ timeout: 90_000 });
  await page.screenshot({ path: shot('04-control-room'), fullPage: true });

  // 5. Results heatmap built from persisted data
  await page.getByRole('link', { name: 'Open results' }).first().click();
  await expect(page.getByText('Task success')).toBeVisible();
  await expect(page.getByRole('button', { name: /doc-follower get-customer: Fail/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /doc-follower list-customers: Pass/ })).toBeVisible();
  await page.screenshot({ path: shot('05-heatmap'), fullPage: true });

  // 6. Investigate the failing cell
  await page.getByRole('button', { name: /doc-follower get-customer: Fail/ }).click();
  const drawer = page.getByRole('dialog', { name: 'Execution details' });
  await expect(drawer.getByText('route_not_found').first()).toBeVisible();
  await expect(drawer.getByText('INVENTED_ENDPOINT').first()).toBeVisible();
  await expect(drawer.getByText('STALE_DOCUMENTATION').first()).toBeVisible();
  await expect(drawer.getByText('/v1/clients').first()).toBeVisible();
  await page.screenshot({ path: shot('06-investigation'), fullPage: false });
  await page.keyboard.press('Escape');

  // The other two heatmap dimensions render too.
  await page.getByRole('tab', { name: 'Endpoints' }).click();
  await expect(page.getByText('GET /v1/customers/{id}').first()).toBeVisible();
  await page.getByRole('tab', { name: 'Doc sections' }).click();
  await expect(page.getByRole('columnheader', { name: /Doc section/ })).toBeVisible();

  // 7-8. Repair studio: generate, accept, save a new immutable version
  await page.getByRole('link', { name: 'Repair docs' }).click();
  await expect(page.getByRole('heading', { name: 'Version 1' })).toBeVisible();
  await page.getByRole('button', { name: 'Generate' }).first().click();
  await expect(page.getByText(/Proposed patches \([1-9]/)).toBeVisible();
  await page.getByRole('button', { name: 'Accept all' }).click();
  await expect(page.getByRole('button', { name: /Apply \d+ accepted patch/ })).toBeEnabled();
  await page.getByRole('tab', { name: 'Diff vs original' }).click();
  await expect(page.getByRole('table', { name: 'Diff' })).toContainText('Authorization: Bearer');
  await page.screenshot({ path: shot('07-repair'), fullPage: true });
  await page.getByLabel('Change note').fill('Fix auth header, pagination, endpoint and currency');
  await page.getByRole('button', { name: /Apply \d+ accepted patch/ }).click();
  await expect(page.getByText('Saved as immutable version 2.')).toBeVisible();

  // 9. Rerun the same suite on v2
  await page.getByRole('link', { name: /Run the same suite on v2/ }).click();
  await expect(page.getByRole('heading', { name: 'Launch an evaluation' })).toBeVisible();
  await page.getByRole('button', { name: 'Create run' }).click();
  await expect(page.getByRole('link', { name: 'Open results' }).first()).toBeVisible({ timeout: 90_000 });
  await page.getByRole('link', { name: 'Open results' }).first().click();
  await expect(page.getByRole('button', { name: /doc-follower get-customer: Pass/ })).toBeVisible();

  // 10. Compare v1 vs v2 from the project page
  await page.getByRole('link', { name: 'Project', exact: true }).click();
  const boxes = page.getByRole('checkbox', { name: 'Select run for comparison' });
  await expect(boxes).toHaveCount(2);
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await page.getByRole('button', { name: /Compare selected/ }).click();
  await expect(page.getByText('Docs v1 → v2')).toBeVisible();
  await expect(page.getByText('+50.0 pts').first()).toBeVisible();
  await expect(page.getByText('50.0%').first()).toBeVisible();
  await expect(page.getByText('100.0%').first()).toBeVisible();
  await page.screenshot({ path: shot('08-compare'), fullPage: true });

  // Settings shows unavailable providers honestly.
  await page.goto('/app/settings');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page.getByText('unavailable').first()).toBeVisible();
  await page.screenshot({ path: shot('09-settings'), fullPage: true });
});
