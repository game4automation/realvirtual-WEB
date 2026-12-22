// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2364 phase 1a: controller contracts through the real RVViewer facade. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Vector3 } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';

let handle: TestViewerHandle | null = null;
let viewer: RVViewer;

beforeEach(async () => {
  handle = await createTestViewer('webgl', { width: 200, height: 150, desRunner: false });
  viewer = handle.viewer;
  // No assertions depend on requestAnimationFrame or elapsed wall-clock time.
  viewer.loop.stop();
}, 60_000);

afterEach(() => {
  try {
    viewer?.endCapture();
  } finally {
    handle?.dispose();
    handle = null;
    vi.restoreAllMocks();
  }
});

async function tinyModelBytes(partName: string): Promise<ArrayBuffer> {
  const root = new Group();
  root.name = 'ControllerModel';
  const geometry = new BoxGeometry(1, 1, 1);
  const material = new MeshStandardMaterial({ color: 0x336699 });
  const part = new Mesh(geometry, material);
  part.name = partName;
  root.add(part);
  try {
    return await objectToGlb(root);
  } finally {
    geometry.dispose();
    material.dispose();
  }
}

const CAPTURE_OPTIONS = { width: 160, height: 120, frameDt: 1 / 30 };

function expectOutsideCapture(): void {
  expect(viewer.isCapturing).toBe(false);
  expect(viewer.captureAbortReason).toBeNull();
  expect(viewer.captureRenderSize).toBeNull();
  expect(() => viewer.captureStep(1)).toThrow(new Error('captureStep() outside a capture'));
  expect(() => viewer.setCaptureCameraPose(new Vector3(1, 2, 3), new Vector3()))
    .toThrow(new Error('setCaptureCameraPose() outside a capture'));
  expect(() => viewer.captureRenderFrame(0, 1 / 30))
    .toThrow(new Error('captureRenderFrame() outside a capture'));
}

describe('RVViewer controller identity', () => {
  it('passes the original viewer and a working context to init; registration stays fluent', () => {
    const init = vi.fn<NonNullable<RVViewerPlugin['init']>>();
    const plugin: RVViewerPlugin = { id: 'controller-identity', init };

    expect(viewer.use(plugin)).toBe(viewer);
    expect(init).toHaveBeenCalledTimes(1);
    expect(init.mock.calls[0]).toHaveLength(2);
    expect(init.mock.calls[0][0]).toBe(viewer);
    const context = init.mock.calls[0][1];
    expect(context?.nodes).toBeNull();
    expect(context?.simLoop).toBe(viewer._simLoop);
    context?.controls.setEnabled(false);
    expect(viewer.controls.enabled).toBe(false);
    context?.controls.setEnabled(true);
    expect(viewer.controls.enabled).toBe(true);

    const factory = vi.fn(async () => ({ default: { id: 'controller-fluent-lazy' } }));
    expect(viewer.registerLazy('controller-fluent-lazy', factory)).toBe(viewer);
    expect(factory).not.toHaveBeenCalled();
    expect(viewer.getPlugin(plugin.id)).toBe(plugin);
  });

  it('delivers the current LoadResult to late plugins and replaces bake claims on the next load', async () => {
    let claims: Array<{ path: string; role: 'merge' | 'chunk' }> = [
      { path: 'ControllerModel/First', role: 'merge' },
    ];
    const bakeClaims = vi.fn(() => claims);
    viewer.use({ id: 'controller-claims', bakeClaims });
    expect(viewer.collectedBakeClaims).toEqual([]);

    const first = await viewer.loadModel('controller-first.glb', {
      data: await tinyModelBytes('First'), selfContained: true,
    });
    const firstLoaded = vi.fn<NonNullable<RVViewerPlugin['onModelLoaded']>>();
    viewer.use({ id: 'controller-after-first', onModelLoaded: firstLoaded });
    expect(firstLoaded).toHaveBeenCalledTimes(1);
    expect(firstLoaded.mock.calls[0][0]).toBe(first);
    expect(firstLoaded.mock.calls[0][1]).toBe(viewer);
    const firstClaims = viewer.collectedBakeClaims;
    expect(firstClaims).toEqual([
      { path: 'ControllerModel/First', role: 'merge', pluginId: 'controller-claims' },
    ]);
    expect(bakeClaims).toHaveBeenCalledTimes(1);

    viewer.clearModel();
    const betweenLoads = vi.fn<NonNullable<RVViewerPlugin['onModelLoaded']>>();
    viewer.use({ id: 'controller-between-loads', onModelLoaded: betweenLoads });
    expect(betweenLoads).not.toHaveBeenCalled();
    claims = [{ path: 'ControllerModel/Second', role: 'chunk' }];
    const second = await viewer.loadModel('controller-second.glb', {
      data: await tinyModelBytes('Second'), selfContained: true,
    });
    expect(second).not.toBe(first);
    expect(firstLoaded).toHaveBeenCalledTimes(2);
    expect(firstLoaded.mock.calls[1][0]).toBe(second);
    expect(firstLoaded.mock.calls[1][1]).toBe(viewer);
    expect(betweenLoads).toHaveBeenCalledTimes(1);
    expect(betweenLoads.mock.calls[0][0]).toBe(second);
    expect(betweenLoads.mock.calls[0][1]).toBe(viewer);

    const secondLoaded = vi.fn<NonNullable<RVViewerPlugin['onModelLoaded']>>();
    viewer.use({ id: 'controller-after-second', onModelLoaded: secondLoaded });
    expect(secondLoaded).toHaveBeenCalledTimes(1);
    expect(secondLoaded.mock.calls[0][0]).toBe(second);
    expect(secondLoaded.mock.calls[0][0]).not.toBe(first);
    expect(secondLoaded.mock.calls[0][1]).toBe(viewer);
    expect(viewer.collectedBakeClaims).toEqual([
      { path: 'ControllerModel/Second', role: 'chunk', pluginId: 'controller-claims' },
    ]);
    expect(viewer.collectedBakeClaims).not.toBe(firstClaims);
    expect(firstClaims).toEqual([
      { path: 'ControllerModel/First', role: 'merge', pluginId: 'controller-claims' },
    ]);
    expect(bakeClaims).toHaveBeenCalledTimes(2);
  }, 60_000);

  it('warns and returns before initializing, registering, or emitting for a duplicate id', () => {
    const originalInit = vi.fn();
    const original: RVViewerPlugin = { id: 'controller-duplicate', init: originalInit };
    viewer.use(original, 'extension');
    const changed = vi.fn();
    viewer.on('plugins-changed', changed);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const duplicateInit = vi.fn();

    expect(viewer.use({ id: original.id, init: duplicateInit }, 'project')).toBe(viewer);

    expect(warn.mock.calls).toEqual([["[RVViewer] Plugin 'controller-duplicate' already registered"]]);
    expect(originalInit).toHaveBeenCalledTimes(1);
    expect(duplicateInit).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(viewer.getPlugin(original.id)).toBe(original);
    expect(viewer.getPlugins().filter((plugin) => plugin.id === original.id)).toEqual([original]);
    expect(viewer.getPluginOrigin(original.id)).toBe('extension');
  });

  it('round-trips the user override with exact lifecycle calls and plugins-changed kinds', () => {
    const onDeactivate = vi.fn();
    const onActivate = vi.fn();
    const plugin: RVViewerPlugin = { id: 'controller-toggle', onDeactivate, onActivate };
    viewer.use(plugin);
    const changed = vi.fn();
    viewer.on('plugins-changed', changed);

    viewer.setPluginUserEnabled(plugin.id, false);
    expect(viewer.isPluginDisabled(plugin.id)).toBe(true);
    expect(viewer.isPluginUserDisabled(plugin.id)).toBe(true);
    expect([...viewer.getPluginUserDisabledIds()]).toEqual([plugin.id]);
    expect(viewer.getPersistedPluginOverrideIds()).toEqual([plugin.id]);
    expect(onDeactivate.mock.calls).toEqual([[viewer]]);
    expect(onActivate).not.toHaveBeenCalled();

    viewer.setPluginUserEnabled(plugin.id, true);
    expect(viewer.isPluginDisabled(plugin.id)).toBe(false);
    expect(viewer.isPluginUserDisabled(plugin.id)).toBe(false);
    expect([...viewer.getPluginUserDisabledIds()]).toEqual([]);
    expect(viewer.getPersistedPluginOverrideIds()).toEqual([]);
    expect(onDeactivate).toHaveBeenCalledTimes(1);
    expect(onActivate.mock.calls).toEqual([[viewer]]);
    expect(changed.mock.calls).toEqual([
      [{ kind: 'disabled', id: plugin.id }],
      [{ kind: 'user-disabled', id: plugin.id }],
      [{ kind: 'enabled', id: plugin.id }],
      [{ kind: 'user-enabled', id: plugin.id }],
    ]);
    expect(viewer.getPlugin(plugin.id)).toBe(plugin);
  });

  it('removes a non-core plugin, disposes it once, and clears its origin and overrides', () => {
    const dispose = vi.fn();
    const plugin: RVViewerPlugin = { id: 'controller-remove', core: false, dispose };
    viewer.use(plugin, 'extension');
    viewer.setPluginUserEnabled(plugin.id, false);
    const changed = vi.fn();
    viewer.on('plugins-changed', changed);

    expect(viewer.removePlugin(plugin.id)).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(viewer.getPlugin(plugin.id)).toBeUndefined();
    expect(viewer.getPlugins().filter((candidate) => candidate.id === plugin.id)).toEqual([]);
    expect(viewer.getPluginOrigin(plugin.id)).toBe('unknown');
    expect(viewer.isPluginDisabled(plugin.id)).toBe(false);
    expect(viewer.isPluginUserDisabled(plugin.id)).toBe(false);
    expect(viewer.getPersistedPluginOverrideIds()).toEqual([]);
    expect(viewer.removePlugin(plugin.id)).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(changed.mock.calls).toEqual([[{ kind: 'removed', id: plugin.id }]]);
  });

  it('resolves one lazy instance for two callers waiting on the same factory', async () => {
    const constructed = vi.fn();
    const init = vi.fn<NonNullable<RVViewerPlugin['init']>>();
    class LazyPlugin implements RVViewerPlugin {
      readonly id = 'controller-parallel-lazy';
      init = init;
      constructor() { constructed(); }
    }
    let release!: (module: { default: typeof LazyPlugin }) => void;
    const gate = new Promise<{ default: typeof LazyPlugin }>((resolve) => { release = resolve; });
    const factory = vi.fn(() => gate);
    viewer.registerLazy('controller-parallel-lazy', factory);
    const changed = vi.fn();
    viewer.on('plugins-changed', changed);

    const firstPending = viewer.resolvePlugin('controller-parallel-lazy');
    const secondPending = viewer.resolvePlugin('controller-parallel-lazy');
    // memoizeAsync starts the loader in a microtask; the explicit gate holds it open.
    await Promise.resolve();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(constructed).not.toHaveBeenCalled();
    expect(viewer.getPlugin('controller-parallel-lazy')).toBeUndefined();
    release({ default: LazyPlugin });
    const [first, second] = await Promise.all([firstPending, secondPending]);

    expect(first).toBeInstanceOf(LazyPlugin);
    expect(second).toBe(first);
    expect(viewer.getPlugin('controller-parallel-lazy')).toBe(first);
    expect(await viewer.resolvePlugin('controller-parallel-lazy')).toBe(first);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(constructed).toHaveBeenCalledTimes(1);
    expect(init).toHaveBeenCalledTimes(1);
    expect(init.mock.calls[0][0]).toBe(viewer);
    expect(init.mock.calls[0][1]?.simLoop).toBe(viewer._simLoop);
    expect(viewer.getPluginOrigin('controller-parallel-lazy')).toBe('core');
    expect(changed.mock.calls).toEqual([[{ kind: 'registered', id: 'controller-parallel-lazy' }]]);
  });

  it('reports the no-model capture preflight and rejects capture operations without a session', () => {
    expect(viewer.capturePreflight()).toBe('No model is loaded.');
    expect(() => viewer.beginCapture(CAPTURE_OPTIONS)).toThrow(new Error('No model is loaded.'));
    expectOutsideCapture();
    expect(viewer.endCapture()).toBeUndefined();
    expect(viewer.endCapture()).toBeUndefined();
    expectOutsideCapture();
    expect(viewer.capturePreflight()).toBe('No model is loaded.');
  });

  it.each([
    { action: 'clear', reason: 'the model was changed during the capture' },
    { action: 'dispose', reason: 'the viewer was disposed during the capture' },
  ] as const)('aborts an active capture on $action and releases its lock idempotently', async ({ action, reason }) => {
    await viewer.loadModel('controller-capture.glb', {
      data: await tinyModelBytes('Capture'), selfContained: true,
    });
    viewer.loop.stop();
    expect(viewer.capturePreflight()).toBeNull();
    try {
      // A disposed capture must not resume even a previously running loop.
      // beginCapture stops it in this same synchronous turn, before any frame runs.
      if (action === 'dispose') viewer.loop.start();
      viewer.beginCapture(CAPTURE_OPTIONS);
      expect(viewer.isCapturing).toBe(true);
      expect(viewer.captureAbortReason).toBeNull();
      expect(viewer.captureRenderSize).toEqual({ width: 160, height: 120 });
      expect(viewer.capturePreflight()).toBe('A video capture is already running on this viewer.');

      if (action === 'clear') viewer.clearModel();
      else handle!.dispose();

      expect(viewer.isCapturing).toBe(true);
      expect(viewer.captureAbortReason).toBe(reason);
      // Install these AFTER clear/dispose so only endCapture's restoration is observed.
      const setSize = vi.spyOn(viewer.renderer, 'setSize');
      const start = vi.spyOn(viewer.loop, 'start');
      expect(viewer.endCapture()).toBeUndefined();
      expectOutsideCapture();
      expect(start).not.toHaveBeenCalled();
      if (action === 'dispose') expect(setSize).not.toHaveBeenCalled();
      else expect(setSize).toHaveBeenLastCalledWith(200, 150, false);

      setSize.mockClear();
      expect(viewer.endCapture()).toBeUndefined();
      expectOutsideCapture();
      expect(setSize).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    } finally {
      viewer.endCapture();
    }
  }, 60_000);
});
