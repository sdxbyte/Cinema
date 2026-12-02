import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const SAMPLE_MP4_PATH = path.resolve(process.cwd(), 'fixtures/media/sample-feature.mp4');

test('CINEMA E2E: strict multi-language movies & series, zero login UI, offline device playback, and sharing', async ({
  page,
  context,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  // Intercept external video/subtitle network requests during offline download test for deterministic CI execution
  const sampleMp4Bytes = fs.readFileSync(SAMPLE_MP4_PATH);
  await page.route('https://**/*.mp4*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'video/mp4',
      headers: {
        'Content-Length': String(sampleMp4Bytes.byteLength),
        'Accept-Ranges': 'bytes',
      },
      body: sampleMp4Bytes,
    });
  });

  await page.goto('/');

  // 1. Verify Home screen loads DIRECTLY with zero login UI and strict Movies & Series only
  await expect(page.getByText('Featured Now')).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole('heading', { name: 'Movies', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Series', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Sign In/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Create Account/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Admin', exact: true })).toHaveCount(0);
  await expect(page.getByText(/Redeem Invite/i)).toHaveCount(0);
  await expect(page.getByText(/Test Fixture/i)).toHaveCount(0);
  await expect(page.getByText(/NASA/i)).toHaveCount(0);

  // 2. Test Era (2000-2026) and multi-language filtering on Home
  const eraSelect = page.getByLabel('Filter catalog by era');
  await expect(eraSelect).toBeVisible();
  await eraSelect.selectOption('2000-2026');
  await expect(page.getByText(/2024|2025|2023|2020/).first()).toBeVisible({ timeout: 5000 });
  await eraSelect.selectOption('all');

  const langSelect = page.getByLabel('Filter catalog by language');
  await expect(langSelect).toBeVisible();
  await langSelect.selectOption('hi');
  await expect(page.getByText(/Hindi/i).first()).toBeVisible({ timeout: 5000 });
  await langSelect.selectOption('all');

  // 3. Test Search filtering
  await page.getByRole('button', { name: 'Search', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Search Movies & Series' })).toBeVisible();
  await page.getByLabel('Search movies and series').fill('Haider');
  await expect(page.getByRole('heading', { name: /Haider/i }).first()).toBeVisible({ timeout: 8000 });

  // 4. Return Home, open first movie -> check subtitles/language -> Download -> Offline Device Playback
  await page.getByRole('button', { name: 'Home', exact: true }).first().click();
  await page.getByRole('button', { name: 'Details' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByText(/Subtitles:/i).first()).toBeVisible({ timeout: 5000 });

  await page.getByRole('button', { name: /Download \(/i }).click();
  await page.getByRole('button', { name: 'Close details' }).click();

  await page.getByRole('button', { name: 'Downloads', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Offline Downloads' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play Offline' }).first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('button', { name: 'Save File' }).first()).toBeVisible();

  await context.setOffline(true);
  await expect(page.getByText(/Offline Mode/i)).toBeVisible({ timeout: 5000 });

  await page.getByRole('button', { name: 'Play Offline' }).first().click();
  const video = page.locator('video');
  await expect(video).toBeVisible({ timeout: 10000 });
  const src = await video.getAttribute('src');
  expect(src).toMatch(/^blob:/);

  await page.getByRole('button', { name: 'Close player' }).click();
  await context.setOffline(false);

  // 5. Share a recommendation note directly WITHOUT signing in
  await page.getByRole('button', { name: 'Home', exact: true }).first().click();
  await page.getByRole('button', { name: 'Details' }).click();
  await expect(page.getByRole('button', { name: /Sign in to Recommend/i })).toHaveCount(0);
  await page.getByPlaceholder('Write why people should watch this...').fill('Must watch classic!');
  await page.getByRole('button', { name: 'Share Recommendation' }).click();
  await page.getByRole('button', { name: 'Close details' }).click();
  await expect(page.getByText('Must watch classic!').first()).toBeVisible({ timeout: 10000 });

  expect(errors).toEqual([]);
});
