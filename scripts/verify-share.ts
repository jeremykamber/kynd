// Real-browser drive for the completed analysis report.
// Launches the app, seeds a completed analysis in IndexedDB, drives the report
// page, and saves a full-page screenshot plus a video under .ai/threads.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from 'playwright';
import { findOrStartServer } from '../test/helpers/server';
import type { StageJourney } from '@/domain/entities/StageJourney';

const ANALYSIS_ID = 'verify-app-run';
const ANALYSIS_NAME = 'Pricing page - example.com';
const STAGES = ['interpretation', 'understanding', 'belief', 'motivation', 'action'] as const;
const OUT_DIR = path.resolve(process.cwd(), '.ai', 'threads', 'verify-app');
const VIDEO_DIR = path.join(OUT_DIR, 'video');
const SHOT_TOP = path.join(OUT_DIR, 'after-top.png');
const SHOT_JOURNEY = path.join(OUT_DIR, 'after-journey.png');
const VIDEO = path.join(OUT_DIR, 'after-desktop.webm');

function stage(
  name: StageJourney['stage'],
  description: string,
  outcome: StageJourney['outcome'],
  sentiment: StageJourney['sentiment'] = 'neutral',
): StageJourney {
  return { stage: name, description, sentiment, outcome };
}

function fullJourney(): StageJourney[] {
  return STAGES.map((name, index) =>
    stage(name, `Stage ${index + 1} (${name}): what this persona experienced.`, 'succeeded'),
  );
}

function sparseJourney(): StageJourney[] {
  return [
    stage('interpretation', 'The page names a clear problem.', 'succeeded'),
    stage('understanding', 'Could not find SSO pricing.', 'blocked', 'negative'),
  ];
}

function response(id: string, name: string, occupation: string, journey: StageJourney[]) {
  return {
    id,
    screenshotBase64: 'data:image/png;base64,AAAA',
    rawAnalysis: `Raw cognitive stream for ${name}.`,
    overview: `${name} found the page clear but hesitated on price transparency.`,
    customerJourney: journey,
    researchQuestionAnswer: `${name} would continue but wants pricing upfront.`,
    majorFindings: [
      {
        observation: 'Pricing was unclear',
        evidence: `${name} paused at the pricing section.`,
        impact: 'Reduced trust in the offer.',
      },
    ],
    pointsOfFriction: ['Pricing is unclear'],
    unansweredQuestions: ['What does it cost per seat?'],
    personaProfile: {
      name,
      occupation,
      bigFive: {
        conscientiousness: 80,
        neuroticism: 30,
        openness: 70,
        extraversion: 50,
        agreeableness: 60,
      },
      values: ['Transparency', 'Efficiency'],
      fears: ['Hidden costs'],
      communicationStyle: 'direct',
      decisionStyle: 'data-driven',
    },
  };
}

function persistedState() {
  return JSON.stringify({
    state: {
      analyses: [
        {
          id: ANALYSIS_ID,
          name: ANALYSIS_NAME,
          url: 'https://example.com/pricing',
          status: 'COMPLETED',
          personaCount: 2,
          personaNames: ['Sarah Chen', 'Marcus Lee'],
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          completedResponses: 2,
          totalResponses: 2,
          responses: [
            response('r-1', 'Sarah Chen', 'Senior Engineer', fullJourney()),
            response('r-2', 'Marcus Lee', 'Product Manager', sparseJourney()),
          ],
          synthesis: {
            overview: 'The page persuades, but pricing opacity holds personas back from action.',
            researchQuestionAnswer: 'The page persuades, but pricing opacity holds personas back from action.',
            topFindings: [
              {
                observation: 'Pricing opacity blocks action',
                evidence: 'Both personas asked about cost before deciding.',
                impact: 'Users stop short of conversion.',
                confidence: 'strongly supported',
                affectedPersonaCount: 2,
                totalPersonaCount: 2,
              },
            ],
            disagreements: [
              {
                topic: 'Would they return?',
                split: [
                  { view: 'Yes', personaCount: 1 },
                  { view: 'Only if prices are listed', personaCount: 1 },
                ],
                significance: 'Medium',
              },
            ],
            biggestFrictions: ['Pricing is hidden behind a demo request.'],
            completedCount: 2,
            failedCount: 0,
            totalPersonaCount: 2,
          },
        },
      ],
      dismissedAnalysisIds: [],
    },
    version: 3,
  });
}

async function seed(page: Page) {
  await page.addInitScript((seedValue) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const req = indexedDB.open('keyval-store');
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('keyval')) {
        req.result.createObjectStore('keyval');
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('keyval', 'readwrite');
      tx.objectStore('keyval').put(seedValue, 'analysis-storage');
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    };
    req.onerror = () => resolve();
    return promise;
  }, persistedState());
}

async function main() {
  fs.mkdirSync(VIDEO_DIR, { recursive: true });

  // Drive the dev server a human already has open on 3000 when there is one:
  // Next refuses a second dev server in the same directory, and reusing the
  // running app is exactly what a person would be looking at.
  const REUSE = process.env.SHARE_BASE_URL;
  const server = REUSE
    ? { url: REUSE, process: null as ReturnType<typeof findOrStartServer> extends Promise<infer T> ? (T extends { process: infer P } ? P : never) : never }
    : await findOrStartServer({ preferredPort: 3216 });
  const browser = await chromium.launch({ headless: true });

  // 1. The dashboard, as the owner sees it: build a real link from the real button.
  const ownerCtx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
    recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 900 } },
  });
  const owner = await ownerCtx.newPage();
  const ownerErrors: string[] = [];
  owner.on('pageerror', (err) => {
    if (!err.message.includes('Hydration failed')) ownerErrors.push(err.message);
  });

  let shareUrl = '';
  try {
    await seed(owner);
    await owner.goto(`${server.url}/dashboard/analyses/${ANALYSIS_ID}`, {
      waitUntil: 'networkidle',
      timeout: 60_000,
    });
    await owner.getByText('2 of 2 personas completed').waitFor({ state: 'visible' });
    await owner.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });

    const copy = owner.getByRole('button', { name: 'Copy share link' });
    await copy.waitFor({ state: 'visible' });
    await copy.click();
    await owner.getByText(/Share link copied/).waitFor({ state: 'visible', timeout: 30_000 });

    shareUrl = await owner.evaluate(() => navigator.clipboard.readText());
    assert.match(shareUrl, /\/share#.+/, 'clipboard must hold an absolute /share# URL');
    assert.ok(shareUrl.startsWith('http'), `clipboard must be absolute, got ${shareUrl.slice(0, 30)}`);
    fs.writeFileSync(path.join(OUT_DIR, 'share-url.txt'), shareUrl);
    console.log(`PASS copy link: ${shareUrl.length} chars, origin ${new URL(shareUrl).origin}`);
    await owner.screenshot({ path: path.join(OUT_DIR, 'share-copy-button.png') });

    // The dashboard must still be the dashboard: live chat stays available to
    // the signed-in owner.
    assert.equal(await owner.getByText('Ask the whole audience', { exact: true }).count(), 1);
    console.log('PASS dashboard keeps live chat');

    // 2. A reader with NO storage, NO session, NO cookies: a cold prospect.
    const readerCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const reader = await readerCtx.newPage();
    const readerErrors: string[] = [];
    reader.on('pageerror', (err) => {
      if (!err.message.includes('Hydration failed')) readerErrors.push(err.message);
    });

    await reader.goto(shareUrl, { waitUntil: 'networkidle', timeout: 60_000 });
    await reader.getByText(ANALYSIS_NAME, { exact: true }).waitFor({ state: 'visible' });
    await reader.getByText('2 of 2 personas completed').waitFor({ state: 'visible' });
    assert.equal(await reader.getByText('Top findings', { exact: true }).count(), 1);
    assert.equal(await reader.getByText('Individual persona reports', { exact: true }).count(), 1);

    // Chat must not exist for an anonymous reader.
    assert.equal(await reader.getByText('Ask the whole audience', { exact: true }).count(), 0);
    assert.equal(await reader.locator('button:has-text("Ask Marcus Lee about what they saw")').count(), 0);
    console.log('PASS share page renders the full report, no chat, no storage');

    // The personas and their journeys survive the round trip.
    await reader.locator('button:has-text("Marcus Lee")').first().click();
    await reader.getByText('Blocked at understanding', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await reader.getByText('Not reached', { exact: true }).count(), 3);
    await reader.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
    await reader.waitForTimeout(600);
    await reader.screenshot({ path: path.join(OUT_DIR, 'share-report.png'), fullPage: true });

    // Public chrome, no app shell.
    assert.equal(await reader.locator('header a:has-text("Kynd")').count() > 0, true);
    assert.equal(await reader.getByText('Analyses', { exact: true }).count(), 0);

    // 3. Bad links must never throw and must never render a half report.
    const broken = new URL(shareUrl);
    broken.hash = '#' + broken.hash.slice(1, 40);
    await reader.goto(broken.toString(), { waitUntil: 'networkidle' });
    await reader.getByText('This link is incomplete', { exact: true }).waitFor({ state: 'visible' });
    console.log('PASS truncated link -> clear message');

    await reader.goto(`${server.url}/share`, { waitUntil: 'networkidle' });
    await reader.getByText('This link is incomplete', { exact: true }).waitFor({ state: 'visible' });
    console.log('PASS bare /share -> clear message');

    const foreign = new URL(shareUrl);
    const realFragment = foreign.hash.slice(1);
    const rewritten = realFragment.slice(0, 20) + (realFragment[20] === 'A' ? 'B' : 'A') + realFragment.slice(21);
    foreign.hash = '#' + rewritten;
    await reader.goto(foreign.toString(), { waitUntil: 'networkidle' });
    await reader.getByText('This link is incomplete', { exact: true }).waitFor({ state: 'visible' });
    console.log('PASS corrupt link -> clear message');

    assert.equal(ownerErrors.length, 0, `owner page errors: ${ownerErrors.join('; ')}`);
    assert.equal(readerErrors.length, 0, `reader page errors: ${readerErrors.join('; ')}`);

    console.log(`SHOT ${path.join(OUT_DIR, 'share-report.png')}`);
    await readerCtx.close();
  } finally {
    const video = owner.video();
    await ownerCtx.close();
    const recorded = await video?.path();
    if (recorded) fs.copyFileSync(recorded, path.join(OUT_DIR, 'share-flow.webm'));
    await browser.close();
    if (server.process) server.process.kill('SIGTERM');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
