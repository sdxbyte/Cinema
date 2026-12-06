import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const SAMPLE_MP4_PATH = path.resolve(process.cwd(), 'fixtures/media/sample-feature.mp4');

test('CINEMA Netflix E2E: billboard, swimlanes, My List, search, offline playback, and recommendations', async ({
  page,
  context,
}) => {
  const errors: string[] = [];
  let offlineSimulated = false;
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (offlineSimulated && text.includes('ERR_INTERNET_DISCONNECTED')) return;
      errors.push(text);
    }
  });

  // Intercept external video network requests during offline download test for deterministic CI execution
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

  // 1. Verify Netflix Home billboard and swimlanes load directly with zero login UI
  await expect(page.locator(':text-is("Featured Now"):visible')).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole('heading', { name: 'Top 10 in CINEMA Today' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recommended for You' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recently Added' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Series', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Movies', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Sign In/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Create Account/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Admin', exact: true })).toHaveCount(0);
  await expect(page.getByText(/Redeem Invite/i)).toHaveCount(0);
  await expect(page.getByText(/Test Fixture/i)).toHaveCount(0);
  await expect(page.getByText(/NASA/i)).toHaveCount(0);

  // 2. Test Era (2000-2026) and multi-language pill bottom-sheet filtering on Home
  const eraBtn = page.getByRole('button', { name: 'Filter catalog by era' });
  await expect(eraBtn).toBeVisible();
  await eraBtn.click();
  const eraSheet = page.getByRole('dialog', { name: 'Select release era' });
  await expect(eraSheet).toBeVisible();
  await eraSheet.getByRole('button', { name: '2000–2026' }).click();
  await expect(page.locator('span:visible', { hasText: /2024|2025|2023|2020/ }).first()).toBeVisible({ timeout: 5000 });
  await eraBtn.click();
  await page.getByRole('dialog', { name: 'Select release era' }).getByRole('button', { name: 'All Years' }).click();

  const langBtn = page.getByRole('button', { name: 'Filter catalog by language' });
  await expect(langBtn).toBeVisible();
  await langBtn.click();
  const langSheet = page.getByRole('dialog', { name: 'Select language' });
  await expect(langSheet).toBeVisible();
  await langSheet.getByRole('button', { name: /Hindi/i }).click();
  await expect(page.locator('span:visible', { hasText: /Hindi/i }).first()).toBeVisible({ timeout: 5000 });
  await langBtn.click();
  await page.getByRole('dialog', { name: 'Select language' }).getByRole('button', { name: 'All Languages' }).click();

  // 3. Test Search, Top Searches view, directory URL (/search), and native Back stack returning to Home
  await page.getByRole('button', { name: 'Search', exact: true }).first().click();
  await expect(page).toHaveURL(/\/search$/);
  await expect(page.getByRole('heading', { name: 'Search Movies & Series' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Top Searches' })).toBeVisible();
  await page.getByLabel('Search movies and series').fill('Haider');
  await expect(page.getByRole('heading', { name: /Haider/i }).first()).toBeVisible({ timeout: 8000 });

  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cinema:native-back')));
  await expect(page.locator(':text-is("Featured Now"):visible')).toBeVisible({ timeout: 5000 });
  await expect(page).toHaveURL(/\/$/);

  // 4. Open featured details -> verify subtitles & More Like This -> My List + Download -> Offline Playback
  await page.locator('button:has-text("Details"):visible').first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/Subtitles:/i).first()).toBeVisible({ timeout: 5000 });
  await expect(dialog.getByRole('heading', { name: 'More Like This' })).toBeVisible();

  await dialog.getByRole('button', { name: /^My List$/i }).click();
  await expect(dialog.getByRole('button', { name: 'In My List' })).toBeVisible({ timeout: 5000 });

  await dialog.getByRole('button', { name: /Download \(/i }).click();
  await dialog.getByRole('button', { name: 'Close details' }).click();

  await page.getByRole('button', { name: 'My List', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'My List', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Downloads', exact: true }).first().click();
  await expect(page).toHaveURL(/\/downloads$/);
  await expect(page.getByRole('heading', { name: 'Downloads', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play Offline' }).first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('button', { name: 'Save File' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Delete /i }).first()).toBeVisible();

  offlineSimulated = true;
  await context.setOffline(true);
  await expect(page.getByText(/Offline Mode/i)).toBeVisible({ timeout: 5000 });

  await page.getByRole('button', { name: 'Play Offline' }).first().click();
  const video = page.locator('video');
  await expect(video).toBeVisible({ timeout: 10000 });
  const src = await video.getAttribute('src');
  expect(src).toMatch(/^blob:/);

  // Verify 200% Netflix Player HUD: Audio & Subtitles modal + Quality + Playback Speed segmented bar
  await page.getByRole('button', { name: 'Audio & Subtitles' }).click();
  const audioSubDialog = page.getByRole('dialog', { name: 'Audio and Subtitles settings' });
  await expect(audioSubDialog).toBeVisible();
  await expect(audioSubDialog.getByText('Audio', { exact: true })).toBeVisible();
  await expect(audioSubDialog.getByText('Subtitles', { exact: true })).toBeVisible();
  await audioSubDialog.getByRole('button', { name: 'Close Audio and Subtitles' }).click();

  await page.getByRole('button', { name: 'Video quality' }).click();
  await expect(page.getByRole('dialog', { name: 'Video Quality' })).toBeVisible();
  await page.getByRole('button', { name: 'Close Video Quality' }).click();

  await page.getByRole('button', { name: 'Playback speed' }).click();
  await expect(page.getByRole('dialog', { name: 'Playback Speed' })).toBeVisible();
  await page.getByRole('button', { name: '1.25x' }).click();
  await expect(page.getByRole('button', { name: 'Playback speed' })).toContainText('1.25x');

  await page.getByRole('button', { name: 'Close player' }).click();
  await context.setOffline(false);
  await page.waitForFunction(() => navigator.onLine);
  offlineSimulated = false;

  // 5. Share a recommendation note directly WITHOUT signing in
  await page.getByRole('button', { name: 'Home', exact: true }).first().click();
  await page.locator('button:has-text("Details"):visible').first().click();
  await expect(page.getByRole('button', { name: /Sign in to Recommend/i })).toHaveCount(0);
  await page.getByPlaceholder('Write why people should watch this...').fill('Must watch classic!');
  await page.getByRole('button', { name: 'Share Recommendation' }).click();
  await page.getByRole('button', { name: 'Close details' }).click();
  await expect(page.getByText('Must watch classic!').first()).toBeVisible({ timeout: 10000 });

  expect(errors).toEqual([]);
});

test('CINEMA Netflix Mobile viewport renders cleanly without horizontal overflow', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');

  await expect(page.locator(':text-is("Featured Now"):visible')).toBeVisible({ timeout: 10000 });
  const mobileNav = page.getByRole('navigation', { name: 'Mobile navigation' });
  await expect(mobileNav).toBeVisible();

  // Verify strict 5-tab Netflix mobile navigation bar: Home, Search, My List, Downloads, Profile
  for (const label of ['Home', 'Search', 'My List', 'Downloads', 'Profile']) {
    await expect(mobileNav.getByRole('button', { name: label, exact: true })).toBeVisible();
  }

  // Verify Profile tab renders App Updates, Playback & Subtitles, Catalog Sync & Backup tools and supports Back header
  await mobileNav.getByRole('button', { name: 'Profile', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'App Updates' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Playback & Subtitles' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Catalog Sync & Sources' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Library Backup & Recovery' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Go back' })).toBeVisible();
  await page.getByRole('button', { name: 'Go back' }).click();
  await expect(page.locator(':text-is("Featured Now"):visible')).toBeVisible({ timeout: 5000 });

  // Verify Home quick-filter pill ("Movies") opens Movies browse and supports Back header
  await page.getByRole('button', { name: 'Movies', exact: true }).first().click();
  await expect(page.getByRole('button', { name: 'Go back' })).toBeVisible();
  await page.getByRole('button', { name: 'Go back' }).click();
  await expect(page.locator(':text-is("Featured Now"):visible')).toBeVisible({ timeout: 5000 });

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(overflow).toBe(false);

  // Verify direct directory route /movies resolves cleanly
  await page.goto('/movies');
  await expect(page).toHaveURL(/\/movies$/);
  await expect(page.getByRole('button', { name: 'Go back' })).toBeVisible({ timeout: 8000 });
  expect(errors).toEqual([]);
});
