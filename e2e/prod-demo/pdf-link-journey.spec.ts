// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The served HMI demo opens a PDF from a link by a REAL pointer click: the
 * SYST-320 alarm card's "see manual" link must show the document viewer, and the
 * document must load (pdf.js reports its pages — the page counter and the search
 * toggle exist only then) and paint a page.
 *
 * Why the other journeys did not catch 6.11.0–6.11.2 (togglePdfDocument without a
 * viewer → ui.panel.toggle refused invisibly, the click did nothing): they boot the
 * demo, watch motion and click 2D chrome, but none follows a document link, and the
 * refusal raises no console error, no 404 and no crash card. Only a click that
 * expects the viewer sees it.
 *
 * Only DOM that 6.11.x already renders is used (no new test ids), so the spec also
 * verifies a redeploy of a released build. The title is mirrored in
 * scripts/rv-demo-smoke.mjs (JOURNEY_TITLES, F14) — rename both together.
 */

import { expect, test } from 'playwright/test';
import { blockAnalytics, collectErrors, criticalErrors, openDemoPage, waitForViewerReady } from '../_viewer-ready';
import { EXPECTED_DEMOS } from './_live-target';

test('a manual link opens the PDF viewer and the document loads', async ({ page }) => {
  const errors = collectErrors(page);
  await blockAnalytics(page);
  await openDemoPage(page, `?doc=${encodeURIComponent(EXPECTED_DEMOS.hmi)}&welcome=0`, process.env.RV_SMOKE_EXPECTED_VERSION_LABEL);
  await waitForViewerReady(page);

  // A real click on the link: hover, pointer down/up through the DOM, never a direct call.
  const link = page.getByText('see manual', { exact: true }).first();
  await expect(link, 'the SYST-320 alarm card with its "see manual" link is missing').toBeVisible({ timeout: 20_000 });
  await link.click();

  // The viewer is open on that document …
  const viewer = page.locator('.MuiModal-root').filter({ hasText: 'FANUC CRX — Educational Cell Manual' });
  await expect(viewer, 'click on "see manual" opened no PDF viewer').toBeVisible({ timeout: 15_000 });
  await expect(viewer.getByText(/^Failed to load PDF/)).toHaveCount(0);
  // … and the document loaded: page counter "n / N" with N > 0, and a painted page canvas.
  const counter = viewer.getByText(/^\d+ \/ [1-9]\d*$/);
  await expect(counter, 'the PDF never loaded (no page counter)').toBeVisible({ timeout: 45_000 });
  await expect.poll(() => viewer.locator('canvas').evaluateAll((cs) => cs.some((c) => (c as HTMLCanvasElement).width > 100 && (c as HTMLCanvasElement).height > 100)),
    { message: 'no PDF page was painted', timeout: 30_000 }).toBe(true);

  // Escape closes it (the child modal's own close path).
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0, { timeout: 10_000 });
  expect(criticalErrors(errors), 'page/console errors during the PDF journey').toEqual([]);
});
