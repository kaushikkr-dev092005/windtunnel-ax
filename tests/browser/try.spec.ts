import { expect, test } from '@playwright/test';

test('a public visitor can edit a sentence and run the scripted agents from the landing page', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Try your own edit', exact: true }).click();

  // Opens directly on the editable sentence, labelled Simulated, in a private copy.
  await expect(page).toHaveURL(/\/try\/[A-Za-z0-9_-]{16,}$/);
  const area = page.getByLabel('Your replacement');
  await expect(area).toBeFocused();
  await expect(area).toHaveValue(/\/v1\/customers\/\{id\}/);
  await expect(page.getByText('Simulated').first()).toBeVisible();
  await expect(page.getByText('scripted', { exact: false }).first()).toBeVisible();

  await area.fill((await area.inputValue()).replace('Retrieves a single customer by id.', 'Retrieves a single customer by id (visitor edit).'));
  await page.getByRole('button', { name: 'Run both agents on both versions' }).click();

  await expect(page.getByText('The replacement helped.')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText('your private copy', { exact: true })).toBeVisible();
  // A trial has no public replay panel and no publish control.
  await expect(page.getByRole('button', { name: 'Run again' })).toHaveCount(0);

  // The result survives a reload (the experiment id is in the address).
  await page.reload();
  await expect(page.getByText('The replacement helped.')).toBeVisible();

  // Another visitor gets a different, empty copy.
  const other = await page.context().browser()!.newContext();
  const p2 = await other.newPage();
  await p2.goto(page.url().replace(/\?.*$/, '').replace(/\/try\/.*/, '/try'));
  await expect(p2).toHaveURL(/\/try\/[A-Za-z0-9_-]{16,}$/);
  await expect(p2.getByText('The replacement helped.')).toHaveCount(0);
  await other.close();
});

test('the landing page offers the free try-your-own-edit path next to the recording', async ({ page }) => {
  await page.goto('/');
  const cta = page.getByRole('link', { name: 'Try your own edit with the scripted agents' });
  await expect(cta).toHaveAttribute('href', '/try');
});
