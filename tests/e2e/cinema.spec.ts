import { expect, test } from '@playwright/test';

test('CINEMA E2E: admin setup, catalogue navigation, online playback, and offline IndexedDB playback', async ({ page, context }) => {
  await page.goto('/');

  // Wait for auth form to finish loading
  const submitBtn = page.locator('form button[type="submit"]');
  await expect(submitBtn).toBeVisible({ timeout: 10000 });
  const btnText = (await submitBtn.textContent()) || '';

  if (btnText.includes('Initialize Administrator')) {
    await page.getByLabel('Display Name').fill('Playwright Owner');
    await page.getByLabel('Email Address').fill('e2e-owner@cinema.local');
    await page.getByLabel('Password').fill('CinemaOwner!2026');
    await submitBtn.click();
  } else {
    await page.getByLabel('Email Address').fill('e2e-owner@cinema.local');
    await page.getByLabel('Password').fill('CinemaOwner!2026');
    await submitBtn.click();
  }

  // Verify Home screen loads with Featured Archive
  await expect(page.getByText('Featured Archive')).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole('heading', { name: /Tears of Steel/i }).first()).toBeVisible();

  // Test Search filtering
  await page.getByRole('button', { name: 'Search', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Search Archive' })).toBeVisible();
  await page.getByLabel('Search movies and series').fill('Sintel');
  await expect(page.getByRole('heading', { name: /Sintel/i }).first()).toBeVisible({ timeout: 5000 });

  // Return Home and open Featured Details
  await page.getByRole('button', { name: 'Home', exact: true }).first().click();
  await page.getByRole('button', { name: 'Details' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();

  // Download for offline playback in IndexedDB
  await page.getByRole('button', { name: /Download \(/i }).click();
  await page.getByRole('button', { name: 'Close details' }).click();

  // Navigate to Downloads and wait for completion
  await page.getByRole('button', { name: 'Downloads', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Offline Downloads' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play Offline' }).first()).toBeVisible({ timeout: 15000 });

  // Switch browser context offline and verify offline playback works without internet
  await context.setOffline(true);
  await expect(page.getByText(/Offline Mode/i)).toBeVisible({ timeout: 5000 });

  await page.getByRole('button', { name: 'Play Offline' }).first().click();
  const video = page.locator('video');
  await expect(video).toBeVisible({ timeout: 10000 });
  const src = await video.getAttribute('src');
  expect(src).toMatch(/^blob:/);

  // Close player and restore online state
  await page.getByRole('button', { name: 'Close player' }).click();
  await context.setOffline(false);

  // Verify Admin Console renders Content management modes cleanly
  await page.getByRole('button', { name: 'Admin', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Administrator Console' })).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Series', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Create Series' })).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Episodes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Seasons & Episodes' })).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Sources', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Attach Sources & Subtitles' })).toBeVisible();
});
