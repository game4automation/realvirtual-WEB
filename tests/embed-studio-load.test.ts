// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NeutralToneMapping } from 'three';
import { RVEmbedViewer, type RVEmbedLookReadyDetail } from '../src/embed/rv-embed-viewer';
import { defineRVEmbedElement, type RVEmbedElement } from '../src/embed/rv-embed-element';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import type { BakedAsset } from '../src/core/engine/rv-bake-chunk';
import { documentBytes, innerDataUrl, outerDataUrl } from './helpers/nested-placement-fixture';
import { createStudioElement, installStudioBrowserMocks, installStudioTestHarness, plainBytes, deferred, disposeStudioFixtureResources, trackStudioTargets } from './helpers/embed-studio-fixture';
import type { EmbedBrowserMocks } from './embed-test-kit';

let element: RVEmbedElement;
let mocks: EmbedBrowserMocks;
const engines: RVEmbedViewer[] = [];
const pendingPlacements: Array<() => void> = [];
let nestedFixture: Promise<{ inner: string; bytes: ArrayBuffer }> | undefined;

beforeEach(() => {
  installStudioTestHarness(viewer => engines.push(viewer));
  defineRVEmbedElement();
  mocks = installStudioBrowserMocks();
  element = createStudioElement();
  element.setAttribute('src', 'nested-studio-load.glb');
  element.setAttribute('run', 'manual');
  element.setAttribute('look', 'studio');
  element.setAttribute('quality', 'full');
  element.setAttribute('environment', '/initial.hdr');
  element.setAttribute('exposure', '1.1');
});

afterEach(() => {
  try {
    element.remove();
    for (const engine of engines.splice(0)) engine.dispose();
  } finally {
    for (const open of pendingPlacements.splice(0)) open();
    try { disposeStudioFixtureResources(); }
    finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); mocks.restore(); }
  }
});

async function delayedNestedPlacement() {
  nestedFixture ??= (async () => {
    const inner = await innerDataUrl();
    const outer = await outerDataUrl(inner);
    const bytes = await documentBytes([{ id: 'outer', name: 'Machine_1', url: outer }]);
    return { inner, bytes };
  })();
  const { inner, bytes } = await nestedFixture;
  const started = deferred<BakedAsset>();
  const gate = deferred<void>();
  pendingPlacements.push(() => gate.resolve());
  const delivered = deferred<void>();
  const getOrLoadBaked = ModelCache.prototype.getOrLoadBaked;
  vi.spyOn(ModelCache.prototype, 'getOrLoadBaked').mockImplementation(async function (this: ModelCache, ...args) {
    const baked = await getOrLoadBaked.apply(this, args);
    if (args[0] === inner) {
      // The real recursive recipe has baked the leaf; only its delivery to the
      // real PlacementInstancer is gated, so no timer or alternate load path is needed.
      started.resolve(baked);
      await gate.promise;
      delivered.resolve();
    }
    return baked;
  });
  element.setModelData(bytes.slice(0));
  return { started: started.promise, open: () => gate.resolve(), delivered: delivered.promise };
}

it('defers studio application through nested placement completion and applies only the latest attributes once', async () => {
  const nested = await delayedNestedPlacement();
  const apply = vi.spyOn(RVEmbedViewer.prototype, 'setStudioLook');
  const resources = trackStudioTargets();
  const ready = vi.fn();
  const lookReady = deferred<RVEmbedLookReadyDetail>();
  const events = vi.fn((event: Event) => lookReady.resolve((event as CustomEvent<RVEmbedLookReadyDetail>).detail));
  element.addEventListener('rv-ready', ready);
  element.addEventListener('rv-look-ready', events);
  document.body.append(element);
  const play = element.viewer.play();
  const leaf = await nested.started;
  const viewer = engines[0];
  expect(viewer.loadResult).not.toBeNull();
  expect(viewer.placementInstancer.progress.pending).toBeGreaterThan(0);
  expect(leaf.instances).toBe(0);
  expect(ready).not.toHaveBeenCalled();
  expect(events).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();

  element.setAttribute('environment', '/superseded.hdr');
  element.setAttribute('exposure', '1.2');
  element.setAttribute('quality', 'reduced');
  element.removeAttribute('look');
  element.setAttribute('look', 'studio');
  element.setAttribute('environment', '');
  element.setAttribute('exposure', '1.9');
  element.setAttribute('quality', 'full');
  element.setAttribute('quality', 'reduced');
  expect(apply).not.toHaveBeenCalled();
  expect(events).not.toHaveBeenCalled();
  expect(resources.targets.size).toBe(0);
  const dispose = vi.spyOn(leaf, 'dispose');

  nested.open();
  await play;
  expect(await lookReady.promise).toEqual({ quality: 'reduced', environment: 'fallback' });
  expect(apply).toHaveBeenCalledExactlyOnceWith(true, { environmentUrl: '', exposure: 1.9 });
  expect(ready).toHaveBeenCalledTimes(1);
  expect(events).toHaveBeenCalledTimes(1);
  expect(viewer.placementInstancer.progress).toMatchObject({ total: 2, materialized: 2, pending: 0, missing: 0 });
  expect(leaf.instances).toBe(1);
  expect(viewer.renderer.toneMapping).toBe(NeutralToneMapping);
  expect(viewer.renderer.toneMappingExposure).toBe(1.9);
  expect(viewer.quality).toBe('reduced');
  expect(viewer.renderer.shadowMap.enabled).toBe(false);
  viewer.step(0);
  expect(events).toHaveBeenCalledTimes(1);
  element.remove();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(resources.targets.size).toBe(0);
  expect(resources.textures.size).toBe(0);
});

it('src replacement while a nested placement is pending disposes the old load and reports only the replacement look', async () => {
  const bytes = await plainBytes();
  const nested = await delayedNestedPlacement();
  const resources = trackStudioTargets();
  const ready = vi.fn();
  const lookReady = deferred<RVEmbedLookReadyDetail>();
  const events = vi.fn((event: Event) => lookReady.resolve((event as CustomEvent<RVEmbedLookReadyDetail>).detail));
  const errors = vi.fn();
  element.addEventListener('rv-ready', ready);
  element.addEventListener('rv-look-ready', events);
  element.addEventListener('rv-error', errors);
  document.body.append(element);
  const firstPlay = element.viewer.play();
  const leaf = await nested.started;
  const first = engines[0];
  const canvas = first.renderer.domElement;
  const dispose = vi.spyOn(leaf, 'dispose');
  const abort = vi.spyOn(first.placementInstancer, 'clearDocument');
  expect(first.loadResult).not.toBeNull();
  expect(first.placementInstancer.progress.pending).toBeGreaterThan(0);

  element.setAttribute('src', 'replacement-studio.glb');
  element.setModelData(bytes);
  element.setAttribute('quality', 'reduced');
  element.setAttribute('environment', '');
  element.setAttribute('exposure', '1.7');
  expect(first.isDisposed).toBe(true);
  expect(first.loadResult).toBeNull();
  expect(abort).toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(leaf.disposed).toBe(true);
  await element.viewer.play();
  await firstPlay;
  const second = engines[1];
  expect(second).not.toBe(first);
  expect(second.renderer.domElement).not.toBe(canvas);
  expect(await lookReady.promise).toEqual({ quality: 'reduced', environment: 'fallback' });

  nested.open();
  await nested.delivered;
  expect(leaf.instances).toBe(0);
  expect(first.placementInstancer.getBakeStats()).toMatchObject({ assets: 0, instances: 0 });
  expect(second.placementInstancer.progress).toMatchObject({ total: 0, pending: 0, materialized: 0 });
  expect(second.renderer.toneMappingExposure).toBe(1.7);
  expect(second.quality).toBe('reduced');
  expect(ready).toHaveBeenCalledTimes(1);
  expect((ready.mock.calls[0][0] as CustomEvent<{ viewer: RVEmbedViewer }>).detail.viewer).toBe(second);
  expect(events).toHaveBeenCalledTimes(1);
  expect(errors).not.toHaveBeenCalled();
  second.step(0);
  expect(events).toHaveBeenCalledTimes(1);
  element.remove();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(resources.targets.size).toBe(0);
  expect(resources.textures.size).toBe(0);
});
