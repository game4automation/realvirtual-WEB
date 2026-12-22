// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Guard (05.12.2026): entering the Editor from a fresh start page must not loop in React
// ("Cannot update a component while rendering ... SlotRenderer", then "Maximum update depth
// exceeded" at forceStoreRerender <- CommandRegistry._bump). Steps as reported:
// start page -> Accept -> /?editor -> viewer.modes.setModeAsync('editor').
import { test, expect } from 'playwright/test';
import { answerConsentGate, collectErrors, criticalErrors, waitForViewerReady } from './_viewer-ready';

type TestWindow = Window & { viewer: { modes: { setModeAsync(mode: string): Promise<unknown>; activeMode: string } } };
const LOOP = /Maximum update depth exceeded|Cannot update a component .* while rendering a different component/;

test('editor entry from a fresh start page renders without an update loop', async ({ page }) => {
  test.setTimeout(240_000);
  const errors = collectErrors(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await answerConsentGate(page);
  await page.goto('/?editor', { waitUntil: 'domcontentloaded' });
  await waitForViewerReady(page);
  await page.evaluate(() => (window as TestWindow).viewer.modes.setModeAsync('editor'));
  await page.waitForTimeout(3_000); // a render loop shows up within a few frames
  expect(await page.evaluate(() => (window as TestWindow).viewer.modes.activeMode)).toBe('editor');
  expect(criticalErrors(errors).filter(e => LOOP.test(e) || e.startsWith('pageerror:'))).toEqual([]);
});

// Guard (05.12.2026): "Maximum update depth exceeded" only occurred in a visible browser,
// not headless. Counting subscriber notifications checks the cause deterministically:
// on 05.12., the editor switch produced ~200 bumps on a dev server, but 7 on main
// ee1d457eb. React stops after 50 nested updates; this test holds the notification
// upper bound independently of the burst size.
test('the editor switch notifies command-registry subscribers in a few batches, not once per bump', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await answerConsentGate(page);
  await page.goto('/?editor', { waitUntil: 'domcontentloaded' });
  await waitForViewerReady(page);

  const { notifications, snapshotDelta } = await page.evaluate(async () => {
    const { commandRegistry } = await import('/src/core/hmi/rv-command-registry.ts');
    let notifications = 0;
    const unsubscribe = commandRegistry.subscribe(() => { notifications++; });
    const snapshotBefore = commandRegistry.getSnapshot();
    try {
      await (window as TestWindow).viewer.modes.setModeAsync('editor');
      await new Promise(resolve => setTimeout(resolve, 3_000));
      return { notifications, snapshotDelta: commandRegistry.getSnapshot() - snapshotBefore };
    } finally {
      unsubscribe();
    }
  });

  expect(snapshotDelta, 'the editor switch must touch the command registry').toBeGreaterThan(0);
  expect(notifications, 'Editor switch must batch subscriber notifications below React\'s 50 nested-update limit.').toBeLessThan(50);
  expect(notifications, 'subscribers are never told more often than the registry changed').toBeLessThanOrEqual(snapshotDelta);
});
