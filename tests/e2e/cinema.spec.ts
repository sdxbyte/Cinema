import { expect, test } from '@playwright/test';

test('CINEMA E2E: direct browse-first catalog, offline IndexedDB playback, optional Sign In, and recommendation sharing', async ({
  page,
  context,
}) => {
  await page.goto('/');

  // 1. Verify Home screen loads DIRECTLY with zero login wall and zero Admin/Invite UI
  await expect(page.getByText('Featured Now')).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole('heading', { name: /Tears of Steel/i }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign In' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Admin', exact: true })).toHaveCount(0);
  await expect(page.getByText(/Redeem Invite/i)).toHaveCount(0);

  // 2. Test Search filtering
  await page.getByRole('button', { name: 'Search', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Search Movies & Series' })).toBeVisible();
  await page.getByLabel('Search movies and series').fill('Sintel');
  await expect(page.getByRole('heading', { name: /Sintel/i }).first()).toBeVisible({ timeout: 5000 });

  // 3. Return Home and open Tears of Steel (lightweight test fixture) -> Download -> Offline IndexedDB playback
  await page.getByRole('button', { name: 'Home', exact: true }).first().click();
  await page.getByRole('heading', { name: /Tears of Steel/i }).first().click();
  await expect(page.getByRole('dialog')).toBeVisible();

  await page.getByRole('button', { name: /Download \(/i }).click();
  await page.getByRole('button', { name: 'Close details' }).click();

  await page.getByRole('button', { name: 'Downloads', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Offline Downloads' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play Offline' }).first()).toBeVisible({ timeout: 15000 });

  await context.setOffline(true);
  await expect(page.getByText(/Offline Mode/i)).toBeVisible({ timeout: 5000 });

  await page.getByRole('button', { name: 'Play Offline' }).first().click();
  const video = page.locator('video');
  await expect(video).toBeVisible({ timeout: 10000 });
  const src = await video.getAttribute('src');
  expect(src).toMatch(/^blob:/);

  await page.getByRole('button', { name: 'Close player' }).click();
  await context.setOffline(false);

  // 4. Optional Sign In using permanent credential s.adhikari / admin (still zero Admin UI shown)
  await page.getByRole('button', { name: 'Home', exact: true }).first().click();
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page.getByRole('tab', { name: 'Create Account' })).toBeVisible();
  await page.getByLabel('Username or Email').fill('s.adhikari');
  await page.getByLabel('Password').fill('admin');
  await page.locator('form button[type="submit"]').click();

  await expect(page.getByRole('button', { name: 's.adhikari', exact: true })).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole('button', { name: 'Admin', exact: true })).toHaveCount(0);

  // 5. Share a recommendation note while signed in
  await page.getByRole('button', { name: 'Details' }).click();
  await page.getByPlaceholder('Write why people should watch this...').fill('Must watch classic!');
  await page.getByRole('button', { name: 'Share Recommendation' }).click();
  await page.getByRole('button', { name: 'Close details' }).click();
  await expect(page.getByText('Must watch classic!').first()).toBeVisible({ timeout: 10000 });
});
