// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, test, type Locator } from 'playwright/test';
import { blockAnalytics, openDemoPage, waitForViewerReady } from '../_viewer-ready';
import { EXPECTED_DEMOS } from './_live-target';

// The title is mirrored in scripts/rv-demo-smoke.mjs (JOURNEY_TITLES, F14).
// Core entries from ActivityBar.tsx, plus the registered activity-bar slots.
// Names cover the core buttons whose accessible labels come from MUI Tooltip.
const ALLOWLIST = [
  { id: 'rv-logo-badge', name: /^About$/ },
  // Quiet onboarding: the chooser is no longer opened at start; this core entry reopens it
  // (requestWelcomeModal, local UI only, dismissed below like About).
  { name: /^Start$/ },
  { name: /^Projects(?: — .+)?$/ },
  { name: /^Hierarchy$/ },
  { name: /^Annotations$/ },
  { id: 'activity-problems', name: /^(?:Show|Hide) problems \(\d+\)$/ },
  { name: /^(?:Close )?Multiuser$/ },
  { name: /^AI control — (?:off|connecting…|waiting for approval in the CONNECT tray|on \(\d+ tools\)(?: · .+)?)$/ },
  { name: /^Settings$/ },
  { name: /^Report a problem or suggest an improvement$/ },
  { name: /^(?:realvirtual CONNECT|CONNECT \(connected\)|CONNECT - live data lost)$/ },
  { id: 'usd-tool-button', name: /^USD$/ },
  { id: 'solidcraft-tool-button', name: /^SolidCraft$/ },
  // Last: creating a draft switches to the Browser project, so keep the rest of the round intact.
  // The public Community demo has no editor: this must stay in HMI without crashing.
  { id: 'activity-new-draft', name: /^New document$/ },
] as const;

// These actions leave the viewer or request device permissions. The dev toolbar
// exists only in dev servers (never in a deployed build), so a local run stays green.
const EXCEPTIONS = [/^Start AR$/, /^Open help for .+ \(new tab\)$/, /^Dev tools \(canonical checkout\)$/];

type CrashWindow = Window & { __activityBarCrashes: string[] };

async function inventory(bar: Locator) {
  return bar.locator('button, [role="button"], [data-testid="rv-logo-badge"]').evaluateAll((nodes) => nodes
    // A slot can also render a floating panel inside the rail's DOM subtree.
    .filter((node) => node.closest('[data-ui-panel]') === document.querySelector('[data-testid="activity-bar"]'))
    .filter((node) => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden')
    .map((node) => ({
      id: node.getAttribute('data-testid') ?? '',
      name: node.getAttribute('aria-label') ?? node.getAttribute('title') ?? node.textContent?.trim() ?? '(unnamed)',
    })));
}

test('every visible activity bar entry opens without crashing the interface', async ({ page }) => {
  const boundaryErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().includes('[RootErrorBoundary]')) boundaryErrors.push(msg.text());
  });
  // RootErrorBoundary auto-remounts after 1 s. Latch even a transient crash.
  await page.addInitScript(() => {
    const crashes: string[] = [];
    (window as unknown as CrashWindow).__activityBarCrashes = crashes;
    new MutationObserver(() => {
      const card = document.querySelector('[data-testid="root-error-card"]');
      if (card && crashes.length === 0) crashes.push(card.textContent ?? 'The interface crashed.');
    }).observe(document, { childList: true, subtree: true });
  });
  await blockAnalytics(page);
  await openDemoPage(page, `?doc=${encodeURIComponent(EXPECTED_DEMOS.hmi)}&welcome=0`, process.env.RV_SMOKE_EXPECTED_VERSION_LABEL);
  await waitForViewerReady(page);
  const bar = page.getByTestId('activity-bar');
  await expect(bar).toBeVisible();

  const assertHealthy = async (name: string) => {
    expect(boundaryErrors, `RootErrorBoundary after ${name}`).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as CrashWindow).__activityBarCrashes), `interface crash after ${name}`).toEqual([]);
    await expect(page.getByTestId('root-error-card'), name).toHaveCount(0);
    await expect(page.getByText('The interface crashed.', { exact: true }), name).toHaveCount(0);
  };
  const assertKnown = async () => {
    const entries = await inventory(bar);
    const unknown = entries.filter((entry) => !ALLOWLIST.some((allowed) =>
      ('id' in allowed && allowed.id === entry.id) || allowed.name.test(entry.name))
      && !EXCEPTIONS.some((pattern) => pattern.test(entry.name)));
    expect(unknown, `unclassified activity bar entries: ${unknown.map((entry) => `${entry.name} [${entry.id}]`).join(', ')}`).toEqual([]);
    return entries;
  };
  await assertHealthy('boot');
  const entries = await assertKnown();
  expect(entries.some((entry) => entry.id === 'usd-tool-button'), 'USD regression entry is present').toBe(true);
  const clicked = new Set<number>();
  for (;;) {
    // Re-scan so entries that appear during the journey are checked and clicked
    // too. Match by allowlist identity because labels can change with state.
    // Follow allowlist order so New document changes the project only after the other entries.
    const next = (await assertKnown()).map((entry) => ({
      entry,
      key: ALLOWLIST.findIndex((allowed) => ('id' in allowed && allowed.id === entry.id) || allowed.name.test(entry.name)),
    })).sort((a, b) => a.key - b.key).find(({ key }) => key >= 0 && !clicked.has(key));
    if (!next) break;
    const { entry, key } = next;
    clicked.add(key);
    await test.step(`click ${entry.name}`, async () => {
      const button = entry.id ? bar.getByTestId(entry.id) : bar.getByRole('button', { name: entry.name, exact: true });
      await button.click();
      await page.waitForTimeout(750);
      await assertHealthy(entry.name);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
      await assertHealthy(`${entry.name} / Escape`);
      // A fresh profile's About modal requires its explicit acceptance button;
      // Escape intentionally cannot dismiss that first-visit gate.
      const welcome = page.getByTestId('welcome-dismiss');
      if (await welcome.isVisible()) await welcome.click();
      await assertKnown();
    });
  }
});
