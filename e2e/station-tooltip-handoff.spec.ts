// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { test, expect } from 'playwright/test';
import type { RVViewer } from '../src/core/rv-viewer';

// Local development server, commercial feature enabled. Coordinates are CSS
// pixels in the saved initial view at 1280 x 720. Keep customer assets and
// their locations outside the public tree.
type Point = [number, number];
interface Journey {
  start: string; station: Point; pdf: Point; other: Point;
  nextModel: string; nextPart: Point;
}
const input = process.env.RV_STATION_JOURNEY;

test('station PDF, unclaimed part and model replacement release tooltip ownership', async ({ page }, testInfo) => {
  test.skip(!input, 'RV_STATION_JOURNEY supplies local models and initial-view coordinates');
  test.setTimeout(120_000);
  const scene = JSON.parse(input!) as Journey;
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(scene.start);
  await page.waitForFunction(async () => {
    const path = '/src/core/hmi/rv-command-registry.ts';
    const viewer: RVViewer | undefined = (await import(path)).commandRegistry.getViewer();
    return !!viewer?.currentModelRoot?.getObjectByName('__rvSignalDisplay');
  });
  const state = () => page.evaluate(async () => {
    const commands = '/src/core/hmi/rv-command-registry.ts';
    const store = '/src/core/hmi/tooltip/tooltip-store.ts';
    const registry = '/src/core/hmi/tooltip/tooltip-registry.ts';
    const viewer: RVViewer = (await import(commands)).commandRegistry.getViewer();
    const node = viewer.raycastManager?.hoveredNode;
    let board = false;
    viewer.currentModelRoot?.traverseVisible(part => { if (part.name === '__rvSignalDisplay') board = true; });
    return {
      claimed: !!node && (await import(registry)).tooltipRegistry.isNodeClaimed(node),
      tooltip: !!node && (await import(store)).tooltipStore.getSnapshot().visible
        .some((card: { primary: { worldTarget?: unknown } }) => card.primary.worldTarget === node),
      selected: !!viewer.selectionManager.primaryNode,
      board,
    };
  });
  const capture = async (name: string) => {
    await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
  };
  await page.mouse.move(...scene.station);
  await expect.poll(state).toMatchObject({ claimed: true, tooltip: false, board: true });
  await page.mouse.click(...scene.station);
  await expect.poll(state).toMatchObject({ selected: true, tooltip: false, board: true });
  await capture('station');
  await page.mouse.click(...scene.pdf);
  await expect(page.getByText(/^\d+ \/ [1-9]\d*$/).first()).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('Escape');
  await page.mouse.move(...scene.other);
  await expect.poll(state).toMatchObject({ claimed: false, tooltip: true });
  await capture('outside-station');
  await page.mouse.click(...scene.other);
  await expect.poll(state).toMatchObject({ claimed: false, tooltip: true, board: false });

  // Delay only the next project PDF read. The model change must release
  // both the old node and the eventual object URL.
  await page.evaluate(async () => {
    const project = '/src/core/project/project-store.ts';
    const backend = (await import(project)).getProjectStore().getBackend();
    const read = backend.readDocumentUrl.bind(backend);
    const probe = { waiting: false, releases: 0, resume: () => {} };
    Object.assign(window, { stationProbe: probe });
    backend.readDocumentUrl = async (path: string) => {
      if (!/\.pdf$/i.test(path)) return read(path);
      backend.readDocumentUrl = read;
      const link = await read(path);
      if (!link) throw Error('Missing PDF');
      await new Promise<void>(resolve => { probe.resume = resolve; probe.waiting = true; });
      return { ...link, release() { probe.releases++; link.release(); } };
    };
  });
  await page.mouse.move(...scene.station);
  await page.waitForFunction(() => (window as any).stationProbe.waiting);
  const released = await page.evaluate(async url => {
    const commands = '/src/core/hmi/rv-command-registry.ts';
    const registry = '/src/core/hmi/tooltip/tooltip-registry.ts';
    const viewer: RVViewer = (await import(commands)).commandRegistry.getViewer();
    const previous = viewer.raycastManager!.hoveredNode!;
    await viewer.loadModel(url);
    (window as any).stationProbe.resume();
    return !!previous && !(await import(registry)).tooltipRegistry.isNodeClaimed(previous);
  }, scene.nextModel);
  expect(released).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).stationProbe.releases)).toBe(1);
  await page.mouse.move(...scene.nextPart);
  await expect.poll(state).toMatchObject({ claimed: false, tooltip: true, board: false });
  await capture('metadata-after-switch');
  await page.mouse.click(...scene.nextPart);
  await expect.poll(state).toMatchObject({ claimed: false, tooltip: true, selected: true });
});
