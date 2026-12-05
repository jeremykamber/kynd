// @vitest-environment node
// Dashboard navigation smoke tests against the CURRENT UI (survey form default,
// freeform textarea toggle, demo batch, floating top nav). Seeded with fresh
// state — no live LLM calls.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import type { ChildProcess } from 'child_process';
import { findOrStartServer, SCREENSHOT_DIR, ensureScreenshotDir, SERVER_TIMEOUT } from './helpers/server';
import { neutralNames } from '@/data/genderless_names';
import path from 'path';

const TEST_TIMEOUT = 30_000;

let BASE_URL = '';
let browser: Browser;
let page: Page;
let serverProcess: ChildProcess | null = null;

beforeAll(async () => {
  const result = await findOrStartServer({ preferredPort: 3211 });
  BASE_URL = result.url;
  serverProcess = result.process;
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await ensureScreenshotDir();
}, SERVER_TIMEOUT + 30_000);

afterAll(async () => {
  await browser?.close();
  if (serverProcess) serverProcess.kill('SIGTERM');
});

async function isVisible(selector: string, timeoutMs = 10_000): Promise<boolean> {
  try {
    await page.locator(selector).first().waitFor({ state: 'visible', timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

describe('Dashboard Navigation — E2E', { timeout: TEST_TIMEOUT }, () => {
  it('loads the marketing landing page', async () => {
    const response = await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });
    expect(response?.ok()).toBe(true);
  });

  // The landing page advertises shipped features only. These two strings were
  // removed because gaze maps and pricing validation are not in the app.
  it('advertises shipped features and not roadmap ones', async () => {
    await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });
    const body = (await page.locator('main').innerText()).toLowerCase();

    expect(body).toContain('five stages');
    expect(body).toContain('screenshot');
    expect(body).toContain('interview transcripts');
    expect(body).toContain('pdf');
    expect(body).toContain('hypotheses');

    expect(body).not.toContain('gaze');
    expect(body).not.toContain('validate pricing');
  });

  it('shows the setup view with survey form for a fresh user', async () => {
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

    expect(await isVisible('h1:has-text("Define your target market")')).toBe(true);
    // Survey form is the default input path
    expect(await isVisible('input[placeholder*="Small business owners"]')).toBe(true);
  });

  it('shows Generate Personas disabled until the survey is complete', async () => {
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

    const generateBtn = page.locator('button:has-text("Generate Personas")').first();
    await generateBtn.waitFor({ state: 'visible', timeout: 10_000 });
    expect(await generateBtn.isDisabled()).toBe(true);
  });

  it('switches to freeform mode and shows the audience textarea', async () => {
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

    await page.locator('button:has-text("use a freeform description instead")').first().click();
    expect(await isVisible('textarea[placeholder*="B2B SaaS"]')).toBe(true);
  });

  it('disables Generate Personas in freeform mode when textarea is empty', async () => {
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

    await page.locator('button:has-text("use a freeform description instead")').first().click();
    const generateBtn = page.locator('button:has-text("Generate Personas")').first();
    await generateBtn.waitFor({ state: 'visible', timeout: 10_000 });
    expect(await generateBtn.isDisabled()).toBe(true);
  });

  it('enables Generate Personas in freeform mode when textarea has content', async () => {
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

    await page.locator('button:has-text("use a freeform description instead")').first().click();
    const textarea = page.locator('textarea[placeholder*="B2B SaaS"]').first();
    await textarea.waitFor({ state: 'visible', timeout: 10_000 });
    await textarea.fill('B2B SaaS founders dealing with high churn');

    const generateBtn = page.locator('button:has-text("Generate Personas")').first();
    expect(await generateBtn.isEnabled()).toBe(true);
  });

  it('shows the persona count input with a 1-20 range', async () => {
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

    const countInput = page.locator('#persona-count');
    await countInput.waitFor({ state: 'visible', timeout: 10_000 });
    expect(await countInput.getAttribute('min')).toBe('1');
    expect(await countInput.getAttribute('max')).toBe('20');
  });

  it('navigates to interviews from the setup view link', async () => {
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

    await page.locator('button:has-text("use a freeform description instead")').first().click();
    await page.locator('a:has-text("Generate from interviews")').first().click();
    await page.waitForURL('**/dashboard/interviews', { timeout: 10_000 });
  });

  it('navigates between top nav sections', async () => {
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

    // Personas → Interviews (the pill; the bottom tab bar is display:none here)
    await page.locator('header nav a[href="/dashboard/interviews"]').click();
    await page.waitForURL('**/dashboard/interviews', { timeout: 10_000 });

    // Interviews → Analyses
    await page.locator('header nav a[href="/dashboard/analyses"]').click();
    await page.waitForURL('**/dashboard/analyses', { timeout: 10_000 });

    // Analyses → back to Personas via the top nav
    await page.locator('header nav button:has-text("Personas")').click();
    await page.waitForURL('**/dashboard', { timeout: 10_000 });
  });

  it('navigates with the bottom tab bar on mobile, with no scrolling nav', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

      // Below `lg` the pill is not rendered at all: its items used to
      // overflow a scrollable strip that hid two of the three destinations.
      expect(
        await page
          .locator('header nav')
          .evaluate((el) => getComputedStyle(el).display),
      ).toBe('none');

      // Nothing on the page scrolls sideways.
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);

      const tabBar = page.locator('nav[aria-label="Primary"]');
      await tabBar.waitFor({ state: 'visible', timeout: 10_000 });
      expect(await tabBar.locator('a, button').allInnerTexts()).toEqual([
        'Personas',
        'Interviews',
        'Analyses',
        'Feedback',
      ]);

      await tabBar.locator('a[href="/dashboard/interviews"]').click();
      await page.waitForURL('**/dashboard/interviews', { timeout: 10_000 });

      // The floating "Run Analysis" CTA is only offered once a persona batch
      // exists. With nothing to run it used to float over the setup form as an
      // inert button, so it is not rendered at all now — and cannot overlap the
      // tab bar it used to be pinned behind.
      await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });
      expect(
        await page.evaluate(() =>
          Array.from(document.querySelectorAll('button')).filter((b) =>
            /run analysis/i.test(b.textContent ?? ''),
          ).length,
        ),
      ).toBe(0);
      expect(
        await page.evaluate(() => {
          const bar = document.querySelector('nav[aria-label="Primary"]');
          return bar ? bar.getBoundingClientRect().bottom <= window.innerHeight + 1 : null;
        }),
      ).toBe(true);

      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'dashboard-mobile-tab-bar.png'),
      });
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  });

  it('shows only the bottom tab bar on tablet, never both navs', async () => {
    await page.setViewportSize({ width: 820, height: 1180 });
    try {
      await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

      // The top bar is hidden below `lg`, so a tablet does not get the pill
      // back above the bottom tab bar.
      expect(
        await page.locator('header').evaluate((el) => getComputedStyle(el).display),
      ).toBe('none');

      await page.locator('nav[aria-label="Primary"]').waitFor({ state: 'visible', timeout: 10_000 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);

      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'dashboard-tablet-tab-bar.png'),
      });
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  });

  it('loads the demo persona batch into the main view', async () => {
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: TEST_TIMEOUT });

    const demoBtn = page.locator('button:has-text("Load Demo Persona Batch")').first();
    await demoBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await demoBtn.click();

    // The demo batch opens in the main content area (there is no sidebar).
    expect(await isVisible('main:has-text("B2B SaaS Founders & Developers")')).toBe(true);
    for (const name of neutralNames('B2B SaaS Founders & Developers', 3)) {
      expect(await isVisible(`main:has-text("${name}")`)).toBe(true);
    }
    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, 'dashboard-demo-batch.png'),
      fullPage: true,
    });
  });
});
