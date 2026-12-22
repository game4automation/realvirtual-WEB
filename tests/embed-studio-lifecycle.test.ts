// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Box3, DirectionalLight, Mesh, NeutralToneMapping } from 'three';
import { RVEmbedViewer, type RVEmbedLookReadyDetail } from '../src/embed/rv-embed-viewer';
import { defineRVEmbedElement, type RVEmbedElement } from '../src/embed/rv-embed-element';
import { createStudioViewer, createStudioElement, installStudioBrowserMocks, installStudioTestHarness, plainBytes, sharedStudioPbrTexture, deferred, disposeStudioFixtureResources, environmentResult, recordEnvironments, trackStudioTargets, trackShadowTargets } from './helpers/embed-studio-fixture';
import { computeContentBoundsInto } from '../src/core/engine/rv-scene-scale';
import { createStudioLifecycleFixture } from './helpers/embed-studio-lifecycle-fixture';

const loader = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('../src/embed/rv-embed-environment', () => ({ loadEmbedEnvironment: loader.load }));
const shadowLoader = vi.hoisted(() => ({ bake: vi.fn() }));
vi.mock('../src/embed/rv-embed-contact-shadow', () => ({ bakeEmbedContactShadow: shadowLoader.bake }));
vi.mock('../src/core/engine/rv-gpu-info', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/engine/rv-gpu-info')>(),
  detectActiveGPU: () => ({ vendor: 'NVIDIA', renderer: 'NVIDIA RTX 4090' }),
}));

const viewers: RVEmbedViewer[] = [];
let element: RVEmbedElement | null = null;
const pendingCleanups: Array<() => void> = [];
let lifecycle: ReturnType<typeof createStudioLifecycleFixture>;

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('../src/embed/rv-embed-contact-shadow')>('../src/embed/rv-embed-contact-shadow');
  lifecycle = createStudioLifecycleFixture(loader, shadowLoader, actual.bakeEmbedContactShadow);
  installStudioTestHarness(lifecycle.watchViewer);
});
afterEach(async () => {
  lifecycle.capture();
  const currentElement = element;
  element = null;
  const errors: unknown[] = [];
  // A teardown failure must not leave prototype spies, live contexts or a
  // deliberately abort-ignoring loader behind for the next independent test.
  const cleanups = [
    () => currentElement?.remove(),
    ...viewers.splice(0).map(viewer => () => viewer.dispose()),
    ...pendingCleanups.splice(0),
    () => lifecycle.close(),
    disposeStudioFixtureResources,
    () => loader.load.mockReset(),
    () => shadowLoader.bake.mockReset(),
    () => vi.restoreAllMocks(),
    () => vi.unstubAllGlobals(),
  ];
  for (const cleanup of cleanups) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Studio lifecycle cleanup failed');
});

async function makeViewer(onLookReady?: (detail: RVEmbedLookReadyDetail) => void) {
  const viewer = createStudioViewer({ quality: 'full', onLookReady });
  viewers.push(viewer);
  await viewer.loadModel('studio-lifecycle.glb', await lifecycle.wait('plainBytes', () => plainBytes()));
  return viewer;
}

it('aborts model-replaced work and disposes an old PMREM without ever applying it', async () => {
  const ready = vi.fn();
  const viewer = await makeViewer(ready);
  const resources = trackStudioTargets();
  const applied = recordEnvironments(viewer);
  const pending = lifecycle.delayEnvironment('/old.hdr', viewer);
  viewer.setStudioLook(true, { environmentUrl: '/old.hdr' });
  const signal = await lifecycle.wait('pending.started', () => pending.started);
  const old = environmentResult(viewer);
  const bytes = await lifecycle.wait('plainBytes', () => plainBytes());
  const replacement = viewer.loadModel('replacement.glb', bytes);
  expect(signal.aborted).toBe(true);
  pending.resolve(old.handle);
  await lifecycle.wait('old.disposed', () => old.disposed);
  await lifecycle.wait('replacement', () => replacement);
  expect(applied).not.toContain(old.handle.texture);
  expect(old.dispose).toHaveBeenCalledTimes(1);
  expect(ready).not.toHaveBeenCalled();
  expect(viewer.scene.environment).toBeNull();
  viewer.dispose();
  expect(resources.targets.size).toBe(0);
  expect(resources.textures.size).toBe(0);
});

it('clearStudioLook cancels loading and the next application owns its own generation', async () => {
  const ready = vi.fn();
  const viewer = await makeViewer(ready);
  const resources = trackStudioTargets();
  const applied = recordEnvironments(viewer);
  const pending = lifecycle.delayEnvironment('/cleared.hdr', viewer);
  viewer.setStudioLook(true, { environmentUrl: '/cleared.hdr' });
  const signal = await lifecycle.wait('pending.started', () => pending.started);
  const old = environmentResult(viewer);
  viewer.clearStudioLook();
  viewer.setStudioLook(true, { exposure: 1.6, contactShadow: false });
  const fallback = viewer.scene.environment;
  pending.resolve(old.handle);
  await lifecycle.wait('old.disposed', () => old.disposed);
  expect(signal.aborted).toBe(true);
  expect(applied).not.toContain(old.handle.texture);
  expect(viewer.scene.environment).toBe(fallback);
  expect(ready).toHaveBeenCalledExactlyOnceWith({ quality: 'full', environment: 'fallback' });
  viewer.dispose();
  expect(resources.targets.size).toBe(0);
  expect(resources.textures.size).toBe(0);
});

it('disconnect during loading applies nothing late and returns texture/target counters to their start', async () => {
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  try {
    element = createStudioElement();
    element.setAttribute('src', 'studio-disconnect.glb');
    element.setAttribute('run', 'manual');
    element.setAttribute('quality', 'full');
    element.setAttribute('look', 'studio');
    element.setAttribute('environment', '/disconnect.hdr');
    element.setModelData(await lifecycle.wait('plainBytes', () => plainBytes()));
    const ready = vi.fn();
    element.addEventListener('rv-look-ready', ready);
    let viewer!: RVEmbedViewer;
    element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => {
      viewer = event.detail.viewer;
    }) as EventListener);
    const resources = trackStudioTargets();
    const initial = { targets: resources.targets.size, textures: resources.textures.size };
    const pending = lifecycle.delayEnvironment('/disconnect.hdr', element);
    lifecycle.append(element);
    await lifecycle.wait('viewer.play', () => element!.viewer.play());
    const signal = await lifecycle.wait('pending.started', () => pending.started);
    const applied = recordEnvironments(viewer);
    const old = environmentResult(viewer);
    element.remove();
    expect(signal.aborted).toBe(true);
    expect(viewer.isDisposed).toBe(true);
    pending.resolve(old.handle);
    await lifecycle.wait('old.disposed', () => old.disposed);
    expect(applied).not.toContain(old.handle.texture);
    expect(ready).not.toHaveBeenCalled();
    expect(old.dispose).toHaveBeenCalledTimes(1);
    expect(resources.targets.size).toBe(initial.targets);
    expect(resources.textures.size).toBe(initial.textures);
  } finally { lifecycle.capture(); element?.remove(); mocks.restore(); }
});

it('context loss invalidates pending HDR, and restore reapplies HDR, Neutral and exposure', async () => {
  const ready = deferred<RVEmbedLookReadyDetail>();
  const events: RVEmbedLookReadyDetail[] = [];
  const viewer = await makeViewer((detail) => { events.push(detail); ready.resolve(detail); });
  const resources = trackStudioTargets();
  const applied = recordEnvironments(viewer);
  const pending = lifecycle.delayEnvironment('/restore.hdr', viewer);
  viewer.setStudioLook(true, { environmentUrl: '/restore.hdr', exposure: 1.7 });
  const signal = await lifecycle.wait('pending.started', () => pending.started);
  const old = environmentResult(viewer);
  // The canvas listener exercises unexpected loss as well as manager suspension.
  const canvas = viewer.renderer.domElement;
  // Deliver both browser notifications explicitly, without scheduling a native GPU loss.
  vi.spyOn(viewer.renderer, 'forceContextLoss').mockImplementation(() => {});
  const loss = new Event('webglcontextlost', { cancelable: true });
  viewer.renderer.domElement.dispatchEvent(loss);
  expect(loss.defaultPrevented).toBe(true);
  expect(viewer.isContextSuspended).toBe(true);
  expect(signal.aborted).toBe(true);
  pending.resolve(old.handle);
  await lifecycle.wait('old.disposed', () => old.disposed);
  expect(applied).not.toContain(old.handle.texture);
  expect(events).toHaveLength(0);

  const restored = lifecycle.delayEnvironment('/restore.hdr', viewer);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  expect(viewer.isContextSuspended).toBe(false);
  expect(viewer.renderer.domElement).toBe(canvas);
  expect(viewer.renderer.toneMapping).toBe(NeutralToneMapping);
  expect(viewer.renderer.toneMappingExposure).toBe(1.7);
  expect(viewer.renderer.shadowMap.enabled).toBe(true);
  const fallback = viewer.scene.environment;
  const restoredSignal = await lifecycle.wait('restored.started', () => restored.started);
  expect(restoredSignal.aborted).toBe(false);
  const final = environmentResult(viewer);
  const render = vi.spyOn(viewer.renderer, 'render');
  restored.resolve(final.handle);
  expect(await lifecycle.wait('ready.promise', () => ready.promise)).toEqual({ quality: 'full', environment: 'hdri' });
  expect(render).toHaveBeenCalled();
  expect(viewer.scene.environment).toBe(final.handle.texture);
  expect(viewer.scene.environment).not.toBe(fallback);
  expect(events).toHaveLength(1);
  viewer.dispose();
  expect(final.dispose).toHaveBeenCalledTimes(1);
  expect(resources.targets.size).toBe(0);
  expect(resources.textures.size).toBe(0);
});

it('restores an already-final HDR look through the element manager path', async () => {
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  try {
    element = createStudioElement();
    element.setAttribute('src', 'studio-manager-restore.glb');
    element.setAttribute('run', 'manual');
    element.setAttribute('quality', 'full');
    element.setAttribute('look', 'studio');
    element.setAttribute('environment', '/final.hdr');
    element.setAttribute('exposure', '1.2');
    element.setModelData(await lifecycle.wait('plainBytes', () => plainBytes()));
    let viewer!: RVEmbedViewer;
    element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => {
      viewer = event.detail.viewer;
    }) as EventListener);
    const events: RVEmbedLookReadyDetail[] = [];
    let nextReady = deferred<void>();
    element.addEventListener('rv-look-ready', ((event: CustomEvent<RVEmbedLookReadyDetail>) => {
      events.push(event.detail); nextReady.resolve();
    }) as EventListener);
    const resources = trackStudioTargets();
    const first = lifecycle.delayEnvironment('/final.hdr', element);
    lifecycle.append(element);
    await lifecycle.wait('viewer.play', () => element!.viewer.play());
    await lifecycle.wait('first.started', () => first.started);
    const initial = environmentResult(viewer);
    first.resolve(initial.handle);
    await lifecycle.wait('nextReady.promise', () => nextReady.promise);
    expect(events).toEqual([{ quality: 'full', environment: 'hdri' }]);
    expect(element.suspendManagedContext()).toBe(true);
    expect(initial.dispose).toHaveBeenCalledTimes(1);
    nextReady = deferred<void>();
    const restored = lifecycle.delayEnvironment('/final.hdr', element);
    expect(element.resumeManagedContext()).toBe(true);
    await lifecycle.wait('restored.started', () => restored.started);
    const final = environmentResult(viewer);
    restored.resolve(final.handle);
    await lifecycle.wait('nextReady.promise', () => nextReady.promise);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ quality: 'full', environment: 'hdri' });
    expect(viewer.scene.environment).toBe(final.handle.texture);
    expect(viewer.renderer.toneMapping).toBe(NeutralToneMapping);
    expect(viewer.renderer.toneMappingExposure).toBe(1.2);
    element.remove();
    expect(resources.targets.size).toBe(0);
    expect(resources.textures.size).toBe(0);
  } finally { lifecycle.capture(); element?.remove(); mocks.restore(); }
});

it('terminal dispose rejects late PMREM results without rendering or readiness', async () => {
  const ready = vi.fn();
  const viewer = await makeViewer(ready);
  const resources = trackStudioTargets();
  const applied = recordEnvironments(viewer);
  const pending = lifecycle.delayEnvironment('/disposed.hdr', viewer);
  viewer.setStudioLook(true, { environmentUrl: '/disposed.hdr' });
  const signal = await lifecycle.wait('pending.started', () => pending.started);
  const late = environmentResult(viewer);
  viewer.dispose();
  const render = vi.spyOn(viewer.renderer, 'render');
  pending.resolve(late.handle);
  await lifecycle.wait('late.disposed', () => late.disposed);
  expect(signal.aborted).toBe(true);
  expect(applied).not.toContain(late.handle.texture);
  expect(render).not.toHaveBeenCalled();
  expect(ready).not.toHaveBeenCalled();
  expect(resources.targets.size).toBe(0);
  expect(resources.textures.size).toBe(0);
});


async function shadowResult(viewer: RVEmbedViewer) {
  const actual = await vi.importActual<typeof import('../src/embed/rv-embed-contact-shadow')>('../src/embed/rv-embed-contact-shadow');
  const ground = viewer.scene.getObjectByName('__rv_embed_studio_ground');
  const handle = actual.bakeEmbedContactShadow(viewer.renderer, viewer.scene,
    computeContentBoundsInto(viewer.loadResult!.root, new Box3()), ground ? [ground] : [],
    0.22, 1, new AbortController().signal);
  const disposed = deferred<void>();
  const original = handle.dispose.bind(handle);
  let released = false;
  const dispose = vi.spyOn(handle, 'dispose').mockImplementation(() => {
    if (released) return;
    released = true;
    original();
    disposed.resolve();
  });
  pendingCleanups.push(() => { if (!released) dispose(); });
  return { handle, dispose, disposed: disposed.promise };
}

it.each((['full', 'reduced'] as const).flatMap(quality =>
  [false, true].map(toggleStudio => ({ quality, toggleStudio }))))
('restores final $quality settings after suspended attribute changes (studio toggled: $toggleStudio)', async ({ quality, toggleStudio }) => {
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  try {
    element = createStudioElement();
    element.setAttribute('src', 'suspended-attributes.glb');
    element.setAttribute('run', 'manual');
    element.setAttribute('quality', 'full');
    element.setAttribute('look', 'studio');
    element.setAttribute('environment', '/before-loss.hdr');
    element.setModelData(await lifecycle.wait('plainBytes', () => plainBytes()));
    const modelReady = deferred<RVEmbedViewer>();
    element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => modelReady.resolve(event.detail.viewer)) as EventListener);
    const lookReady = deferred<RVEmbedLookReadyDetail>();
    const events = vi.fn((event: Event) => lookReady.resolve((event as CustomEvent<RVEmbedLookReadyDetail>).detail));
    element.addEventListener('rv-look-ready', events);
    const resources = trackStudioTargets();
    const initial = { targets: resources.targets.size, textures: resources.textures.size };
    const hdr = lifecycle.delayEnvironment('/before-loss.hdr', element);
    const shadow = lifecycle.delayShadow(element);
    lifecycle.append(element);
    await lifecycle.wait('viewer.play', () => element!.viewer.play());
    const viewer = await lifecycle.wait('modelReady.promise', () => modelReady.promise);
    const hdrSignal = await lifecycle.wait('hdr.started', () => hdr.started);
    const shadowSignal = await lifecycle.wait('shadow.started', () => shadow.started);
    const oldTargets = trackShadowTargets(viewer);
    const oldHdr = environmentResult(viewer);
    const oldShadow = await lifecycle.wait('shadowResult', () => shadowResult(viewer));
    const applied = recordEnvironments(viewer);
    const canvas = viewer.renderer.domElement;
    vi.spyOn(viewer.renderer, 'forceContextLoss').mockImplementation(() => {});
    const loss = new Event('webglcontextlost', { cancelable: true });
    canvas.dispatchEvent(loss);
    expect(loss.defaultPrevented).toBe(true);
    expect(viewer.isContextSuspended).toBe(true);
    expect(hdrSignal.aborted).toBe(true);
    expect(shadowSignal.aborted).toBe(true);
    const frames = viewer.renderedFrames;
    const calls = loader.load.mock.calls.length;
    if (toggleStudio) element.removeAttribute('look');
    element.setAttribute('exposure', '1.8');
    element.setAttribute('environment', '/after-loss.hdr');
    element.setAttribute('quality', 'reduced');
    element.setAttribute('quality', quality);
    if (toggleStudio) element.setAttribute('look', 'studio');
    expect(loader.load).toHaveBeenCalledTimes(calls);
    expect(viewer.renderedFrames).toBe(frames);
    expect(events).not.toHaveBeenCalled();

    const restored = lifecycle.delayEnvironment('/after-loss.hdr', element);
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(viewer.isContextSuspended).toBe(false);
    expect(viewer.renderer.domElement).toBe(canvas);
    expect(viewer.renderedFrames).toBeGreaterThan(frames);
    const targets = trackShadowTargets(viewer);
    const restoredSignal = await lifecycle.wait('restored.started', () => restored.started);
    expect(restoredSignal.aborted).toBe(false);
    expect(loader.load.mock.calls.at(-1)?.[1]).toBe('/after-loss.hdr');
    // Deliver pre-loss work only after the new generation has started.
    hdr.resolve(oldHdr.handle);
    shadow.resolve(oldShadow.handle);
    await lifecycle.wait('oldHdr.disposed', () => oldHdr.disposed);
    await lifecycle.wait('oldShadow.disposed', () => oldShadow.disposed);
    expect(applied).not.toContain(oldHdr.handle.texture);
    expect(oldShadow.handle.plane.parent).toBeNull();
    expect(oldTargets.live.size).toBe(0);
    expect(oldHdr.dispose).toHaveBeenCalledTimes(1);
    expect(oldShadow.dispose).toHaveBeenCalledTimes(1);
    expect(events).not.toHaveBeenCalled();
    const final = environmentResult(viewer);
    const finalFrames = viewer.renderedFrames;
    restored.resolve(final.handle);
    expect(await lifecycle.wait('lookReady.promise', () => lookReady.promise)).toEqual({ quality, environment: 'hdri' });
    expect(viewer.renderedFrames).toBeGreaterThan(finalFrames);
    expect(viewer.scene.environment).toBe(final.handle.texture);
    expect(viewer.renderer.toneMapping).toBe(NeutralToneMapping);
    expect(viewer.renderer.toneMappingExposure).toBe(1.8);
    expect(viewer.quality).toBe(quality);
    expect(viewer.renderer.getPixelRatio()).toBeLessThanOrEqual(quality === 'reduced' ? 1 : element.dprCap);
    expect(viewer.renderer.shadowMap.enabled).toBe(quality === 'full');
    expect(!!viewer.scene.getObjectByName('__rv_embed_contact_shadow')).toBe(quality === 'full');
    viewer.step(0);
    expect(events).toHaveBeenCalledTimes(1);
    element.remove();
    expect(final.dispose).toHaveBeenCalledTimes(1);
    expect(resources.targets.size).toBe(initial.targets);
    expect(resources.textures.size).toBe(initial.textures);
    expect(targets.live.size).toBe(0);
  } finally { lifecycle.capture(); element?.remove(); mocks.restore(); }
});

it.each(['restore', 'dispose'] as const)('keeps restoration listeners after disabling suspended studio until %s', async action => {
  const ready = vi.fn();
  const viewer = await makeViewer(ready);
  const resources = trackStudioTargets();
  viewer.setStudioLook(true, { contactShadow: false });
  expect(ready).toHaveBeenCalledTimes(1);
  ready.mockClear();
  const canvas = viewer.renderer.domElement;
  vi.spyOn(viewer.renderer, 'forceContextLoss').mockImplementation(() => {});
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
  expect(viewer.isContextSuspended).toBe(true);
  const remove = vi.spyOn(canvas, 'removeEventListener');
  viewer.setStudioLook(false);
  expect(remove).not.toHaveBeenCalled();
  const frames = viewer.renderedFrames;
  if (action === 'restore') {
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(viewer.isContextSuspended).toBe(false);
    expect(viewer.renderedFrames).toBeGreaterThan(frames);
    expect(viewer.scene.environment).toBeNull();
  }
  viewer.dispose();
  expect(remove).toHaveBeenCalledWith('webglcontextlost', expect.any(Function));
  expect(remove).toHaveBeenCalledWith('webglcontextrestored', expect.any(Function));
  expect(ready).not.toHaveBeenCalled();
  expect(resources.targets.size).toBe(0);
  expect(resources.textures.size).toBe(0);
});

/** Execute one queued browser frame at a time, including the element's poster callback. */
function queuedAnimationFrames() {
  let id = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
    callbacks.set(++id, callback);
    return id;
  }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn((frame: number) => callbacks.delete(frame)));
  return {
    snapshot: () => [...callbacks.values()],
    flush: () => {
      const frame = [...callbacks.values()];
      callbacks.clear();
      for (const callback of frame) callback(0);
    },
  };
}

async function bootPosterElement(quality: 'full' | 'reduced', studio = true) {
  defineRVEmbedElement();
  installStudioBrowserMocks();
  element = createStudioElement();
  element.setAttribute('src', 'studio-poster.glb');
  element.setAttribute('run', 'manual');
  element.setAttribute('quality', quality);
  element.setAttribute('poster', '/poster.webp');
  if (studio) {
    element.setAttribute('look', 'studio');
    element.setAttribute('environment', '/poster.hdr');
  }
  element.setModelData(await lifecycle.wait('plainBytes', () => plainBytes()));
  const modelReady = deferred<RVEmbedViewer>();
  element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => modelReady.resolve(event.detail.viewer)) as EventListener);
  const lookReady = deferred<RVEmbedLookReadyDetail>();
  const events = vi.fn((event: Event) => lookReady.resolve((event as CustomEvent<RVEmbedLookReadyDetail>).detail));
  element.addEventListener('rv-look-ready', events);
  lifecycle.append(element);
  await lifecycle.wait('viewer.play', () => element!.viewer.play());
  const viewer = await lifecycle.wait('modelReady.promise', () => modelReady.promise);
  const poster = element.shadowRoot!.querySelector<HTMLImageElement>('[part="poster"]')!;
  const fades = new MutationObserver(() => {});
  fades.observe(poster, { attributes: true, attributeFilter: ['data-hidden'] });
  pendingCleanups.push(() => fades.disconnect());
  return { viewer, poster, events, lookReady: lookReady.promise, fades };
}

it.each([
  { quality: 'full', first: 'environment' },
  { quality: 'full', first: 'shadow' },
  { quality: 'reduced', first: 'environment' },
] as const)('keeps the $quality studio poster until final lighting renders ($first delivered first)', async ({ quality, first }) => {
  const frames = queuedAnimationFrames();
  const hdr = lifecycle.delayEnvironment('/poster.hdr', () => element);
  const shadow = quality === 'full' ? lifecycle.delayShadow(() => element) : null;
  const { viewer, poster, events, lookReady, fades } = await bootPosterElement(quality);
  await lifecycle.wait('hdr.started', () => hdr.started);
  if (shadow) await lifecycle.wait('shadow.started', () => shadow.started);
  frames.flush();
  expect(poster.dataset.hidden).toBe('false');
  expect(events).not.toHaveBeenCalled();
  const final = environmentResult(viewer);
  const applied = deferred<void>();
  recordEnvironments(viewer, texture => { if (texture === final.handle.texture) applied.resolve(); });
  const contact = shadow ? await lifecycle.wait('shadowResult', () => shadowResult(viewer)) : null;
  const attached = deferred<void>();
  const add = viewer.scene.add;
  vi.spyOn(viewer.scene, 'add').mockImplementation(function (...objects) {
    const result = add.apply(viewer.scene, objects);
    if (contact && objects.includes(contact.handle.plane)) attached.resolve();
    return result;
  });
  if (shadow && contact) {
    if (first === 'environment') { hdr.resolve(final.handle); await lifecycle.wait('applied.promise', () => applied.promise); }
    else { shadow.resolve(contact.handle); await lifecycle.wait('attached.promise', () => attached.promise); }
    frames.flush();
    expect(poster.dataset.hidden).toBe('false');
    expect(events).not.toHaveBeenCalled();
  }
  const rendered = viewer.renderedFrames;
  if (shadow && contact && first === 'environment') shadow.resolve(contact.handle);
  else hdr.resolve(final.handle);
  expect(await lifecycle.wait('lookReady', () => lookReady)).toEqual({ quality, environment: 'hdri' });
  expect(viewer.renderedFrames).toBeGreaterThan(rendered);
  expect(viewer.scene.environment).toBe(final.handle.texture);
  expect(!!viewer.scene.getObjectByName('__rv_embed_contact_shadow')).toBe(quality === 'full');
  if (quality === 'reduced') expect(shadowLoader.bake).not.toHaveBeenCalled();
  expect(poster.dataset.hidden).toBe('false');
  frames.flush();
  expect(poster.dataset.hidden).toBe('true');
  expect(fades.takeRecords()).toHaveLength(1);
  frames.flush();
  expect(fades.takeRecords()).toHaveLength(0);
  expect(events).toHaveBeenCalledTimes(1);
});

it.each(['environment', 'shadow'] as const)('fades the studio poster when the %s fails and the remaining work settles', async failure => {
  const frames = queuedAnimationFrames();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const hdr = lifecycle.delayEnvironment('/poster.hdr', () => element);
  const shadow = lifecycle.delayShadow(() => element);
  const { viewer, poster, events, lookReady, fades } = await bootPosterElement('full');
  await lifecycle.wait('hdr.started', () => hdr.started);
  await lifecycle.wait('shadow.started', () => shadow.started);
  frames.flush();
  expect(poster.dataset.hidden).toBe('false');
  expect(events).not.toHaveBeenCalled();
  if (failure === 'environment') {
    const contact = await lifecycle.wait('shadowResult', () => shadowResult(viewer));
    shadow.resolve(contact.handle);
    hdr.reject(new Error('HDR unavailable'));
  } else {
    const final = environmentResult(viewer);
    hdr.resolve(final.handle);
    shadow.reject(new Error('Shadow unavailable'));
  }
  expect(await lifecycle.wait('lookReady', () => lookReady)).toEqual({ quality: 'full', environment: failure === 'environment' ? 'fallback' : 'hdri' });
  expect(!!viewer.scene.getObjectByName('__rv_embed_contact_shadow')).toBe(failure !== 'shadow');
  expect(poster.dataset.hidden).toBe('false');
  frames.flush();
  expect(poster.dataset.hidden).toBe('true');
  expect(fades.takeRecords()).toHaveLength(1);
  frames.flush();
  expect(fades.takeRecords()).toHaveLength(0);
  expect(events).toHaveBeenCalledTimes(1);
});

it.each(['replace', 'dispose'] as const)('rejects a queued poster callback after %s, even if delivered after cancellation', async action => {
  const frames = queuedAnimationFrames();
  const hdr = lifecycle.delayEnvironment('/poster.hdr', () => element);
  const { viewer, poster, lookReady } = await bootPosterElement('reduced');
  await lifecycle.wait('hdr.started', () => hdr.started);
  hdr.resolve(environmentResult(viewer).handle);
  await lifecycle.wait('lookReady', () => lookReady);
  // Readiness queued the poster callback after the renderer's pending frame.
  const stale = frames.snapshot().at(-1)!;
  expect(stale).toBeTypeOf('function');
  expect(poster.dataset.hidden).toBe('false');
  if (action === 'dispose') {
    element!.viewer.dispose();
    stale(0);
    expect(viewer.isDisposed).toBe(true);
    expect(poster.dataset.hidden).toBe('false');
    return;
  }
  const finalReady = deferred<void>();
  element!.addEventListener('rv-look-ready', () => finalReady.resolve(), { once: true });
  const modelReady = deferred<RVEmbedViewer>();
  element!.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => modelReady.resolve(event.detail.viewer)) as EventListener, { once: true });
  const next = lifecycle.delayEnvironment('/poster.hdr', element!);
  element!.setAttribute('src', 'replacement-poster.glb');
  element!.setModelData(await lifecycle.wait('plainBytes', () => plainBytes()));
  await lifecycle.wait('viewer.play', () => element!.viewer.play());
  const replacement = await lifecycle.wait('modelReady.promise', () => modelReady.promise);
  await lifecycle.wait('next.started', () => next.started);
  expect(viewer.isDisposed).toBe(true);
  stale(0);
  frames.flush();
  expect(poster.dataset.hidden).toBe('false');
  next.resolve(environmentResult(replacement).handle);
  await lifecycle.wait('finalReady.promise', () => finalReady.promise);
  frames.flush();
  expect(poster.dataset.hidden).toBe('true');
});

it('keeps first-frame poster timing without a studio look', async () => {
  const frames = queuedAnimationFrames();
  const { poster, events, fades } = await bootPosterElement('full', false);
  expect(poster.dataset.hidden).toBe('false');
  expect(loader.load).not.toHaveBeenCalled();
  expect(shadowLoader.bake).not.toHaveBeenCalled();
  frames.flush();
  expect(poster.dataset.hidden).toBe('true');
  expect(fades.takeRecords()).toHaveLength(1);
  frames.flush();
  expect(fades.takeRecords()).toHaveLength(0);
  expect(events).not.toHaveBeenCalled();
});

it.each((['environment', 'shadow'] as const).flatMap(pending =>
  (['quality', 'environment', 'exposure'] as const).map(attribute => ({ pending, attribute }))))
('changing $attribute while $pending is pending cancels the old look and reports only final settings', async ({ pending, attribute }) => {
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  try {
    element = createStudioElement();
    element.setAttribute('src', 'attribute-pending.glb');
    element.setAttribute('run', 'manual');
    element.setAttribute('quality', 'full');
    element.setAttribute('look', 'studio');
    element.setAttribute('environment', '/before.hdr');
    element.setAttribute('exposure', '1.1');
    element.setModelData(await lifecycle.wait('plainBytes', () => plainBytes()));
    const modelReady = deferred<RVEmbedViewer>();
    element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => modelReady.resolve(event.detail.viewer)) as EventListener);
    const nextReady = deferred<RVEmbedLookReadyDetail>();
    const events = vi.fn((event: Event) => nextReady.resolve((event as CustomEvent<RVEmbedLookReadyDetail>).detail));
    element.addEventListener('rv-look-ready', events);
    const resources = trackStudioTargets();
    const hdr = lifecycle.delayEnvironment('/before.hdr', element);
    const shadow = lifecycle.delayShadow(element);
    lifecycle.append(element);
    await lifecycle.wait('viewer.play', () => element!.viewer.play());
    const viewer = await lifecycle.wait('modelReady.promise', () => modelReady.promise);
    const hdrSignal = await lifecycle.wait('hdr.started', () => hdr.started);

    const shadowSignal = await lifecycle.wait('shadow.started', () => shadow.started);

    const targets = trackShadowTargets(viewer);
    const oldHdr = environmentResult(viewer);
    const oldShadow = await lifecycle.wait('shadowResult', () => shadowResult(viewer));
    const applied = deferred<void>();
    const environments = recordEnvironments(viewer, texture => {
      if (texture === oldHdr.handle.texture) applied.resolve();
    });
    const attached = deferred<void>();
    const add = viewer.scene.add;
    vi.spyOn(viewer.scene, 'add').mockImplementation(function (...objects) {
      const result = add.apply(viewer.scene, objects);
      if (objects.includes(oldShadow.handle.plane)) attached.resolve();
      return result;
    });
    // Settle the other part first, so each case isolates one pending decision.
    if (pending === 'environment') { shadow.resolve(oldShadow.handle); await lifecycle.wait('attached.promise', () => attached.promise); }
    else { hdr.resolve(oldHdr.handle); await lifecycle.wait('applied.promise', () => applied.promise); }
    expect(events).not.toHaveBeenCalled();

    const finalHdr = lifecycle.delayEnvironment(attribute === 'environment' ? '/after.hdr' : '/before.hdr', element);
    const value = attribute === 'quality' ? 'reduced' : attribute === 'environment' ? '/after.hdr' : '1.8';
    element.setAttribute(attribute, value);
    expect(hdrSignal.aborted).toBe(true);
    expect(shadowSignal.aborted).toBe(true);
    expect(oldShadow.handle.plane.parent).toBeNull();
    if (pending === 'environment') hdr.resolve(oldHdr.handle);
    else shadow.resolve(oldShadow.handle);
    await lifecycle.wait('oldHdr.disposed', () => oldHdr.disposed);
    await lifecycle.wait('oldShadow.disposed', () => oldShadow.disposed);
    expect(oldHdr.dispose).toHaveBeenCalledTimes(1);
    expect(oldShadow.dispose).toHaveBeenCalledTimes(1);
    if (pending === 'environment') expect(environments).not.toContain(oldHdr.handle.texture);
    expect(events).not.toHaveBeenCalled();

    const finalSignal = await lifecycle.wait('finalHdr.started', () => finalHdr.started);

    expect(finalSignal.aborted).toBe(false);
    expect(loader.load.mock.calls.at(-1)?.[1]).toBe(attribute === 'environment' ? '/after.hdr' : '/before.hdr');
    const final = environmentResult(viewer);
    const frames = viewer.renderedFrames;
    finalHdr.resolve(final.handle);

    const readyDetail = await lifecycle.wait('nextReady.promise', () => nextReady.promise);

    expect(readyDetail).toEqual({ quality: attribute === 'quality' ? 'reduced' : 'full', environment: 'hdri' });
    expect(viewer.renderedFrames).toBeGreaterThan(frames);
    expect(viewer.scene.environment).toBe(final.handle.texture);
    expect(viewer.renderer.toneMapping).toBe(NeutralToneMapping);
    expect(viewer.renderer.toneMappingExposure).toBe(attribute === 'exposure' ? 1.8 : 1.1);
    expect(viewer.quality).toBe(attribute === 'quality' ? 'reduced' : 'full');
    expect(viewer.renderer.shadowMap.enabled).toBe(attribute !== 'quality');
    expect(!!viewer.scene.getObjectByName('__rv_embed_contact_shadow')).toBe(attribute !== 'quality');
    expect(events).toHaveBeenCalledTimes(1);
    viewer.step(0);
    expect(events).toHaveBeenCalledTimes(1);
    element.remove();
    expect(finalSignal.aborted).toBe(true);
    expect(final.dispose).toHaveBeenCalledTimes(1);
    expect(resources.targets.size).toBe(0);
    expect(resources.textures.size).toBe(0);
    expect(targets.live.size).toBe(0);
  } finally {
    lifecycle.capture();
    element?.remove(); mocks.restore();
  }
});

it('disconnect and reconnect cancel pending look jobs, dispose late results and produce one fresh readiness event', async () => {
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  try {
    element = createStudioElement();
    element.setAttribute('src', 'reconnect-pending.glb');
    element.setAttribute('run', 'manual');
    element.setAttribute('quality', 'full');
    element.setAttribute('look', 'studio');
    element.setAttribute('environment', '/reconnect.hdr');
    element.setAttribute('exposure', '1.5');
    element.setModelData(await lifecycle.wait('plainBytes', () => plainBytes()));
    let modelReady = deferred<RVEmbedViewer>();
    element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => modelReady.resolve(event.detail.viewer)) as EventListener);
    const nextReady = deferred<RVEmbedLookReadyDetail>();
    const events = vi.fn((event: Event) => nextReady.resolve((event as CustomEvent<RVEmbedLookReadyDetail>).detail));
    element.addEventListener('rv-look-ready', events);
    const resources = trackStudioTargets();
    const hdr = lifecycle.delayEnvironment('/reconnect.hdr', element);
    const shadow = lifecycle.delayShadow(element);
    lifecycle.append(element);
    await lifecycle.wait('viewer.play', () => element!.viewer.play());
    const first = await lifecycle.wait('modelReady.promise', () => modelReady.promise);
    const canvas = first.renderer.domElement;
    const hdrSignal = await lifecycle.wait('hdr.started', () => hdr.started);
    const shadowSignal = await lifecycle.wait('shadow.started', () => shadow.started);
    const oldTargets = trackShadowTargets(first);
    const oldHdr = environmentResult(first);
    const oldShadow = await lifecycle.wait('shadowResult', () => shadowResult(first));
    element.remove();
    expect(first.isDisposed).toBe(true);
    expect(hdrSignal.aborted).toBe(true);
    expect(shadowSignal.aborted).toBe(true);
    expect(events).not.toHaveBeenCalled();

    modelReady = deferred<RVEmbedViewer>();
    const finalHdr = lifecycle.delayEnvironment('/reconnect.hdr', element);
    const finalShadow = lifecycle.delayShadow(element);
    lifecycle.append(element);
    await lifecycle.wait('viewer.play', () => element!.viewer.play());
    const second = await lifecycle.wait('modelReady.promise', () => modelReady.promise);
    expect(second).not.toBe(first);
    expect(second.renderer.domElement).not.toBe(canvas);
    await lifecycle.wait('finalHdr.started', () => finalHdr.started);
    await lifecycle.wait('finalShadow.started', () => finalShadow.started);
    const targets = trackShadowTargets(second);
    hdr.resolve(oldHdr.handle);
    shadow.resolve(oldShadow.handle);
    await lifecycle.wait('oldHdr.disposed', () => oldHdr.disposed);
    await lifecycle.wait('oldShadow.disposed', () => oldShadow.disposed);
    expect(oldHdr.dispose).toHaveBeenCalledTimes(1);
    expect(oldShadow.dispose).toHaveBeenCalledTimes(1);
    expect(oldTargets.live.size).toBe(0);
    expect(oldShadow.handle.plane.parent).toBeNull();
    expect(events).not.toHaveBeenCalled();
    const final = environmentResult(second);
    const contact = await lifecycle.wait('shadowResult', () => shadowResult(second));
    finalHdr.resolve(final.handle);
    finalShadow.resolve(contact.handle);
    expect(await lifecycle.wait('nextReady.promise', () => nextReady.promise)).toEqual({ quality: 'full', environment: 'hdri' });
    expect(second.scene.environment).toBe(final.handle.texture);
    expect(contact.handle.plane.parent).toBe(second.scene);
    expect(second.renderer.toneMappingExposure).toBe(1.5);
    expect(events).toHaveBeenCalledTimes(1);
    element.remove();
    expect(second.isDisposed).toBe(true);
    expect(final.dispose).toHaveBeenCalledTimes(1);
    expect(contact.dispose).toHaveBeenCalledTimes(1);
    expect(targets.live.size).toBe(0);
    expect(resources.targets.size).toBe(0);
    expect(resources.textures.size).toBe(0);
  } finally { lifecycle.capture(); element?.remove(); mocks.restore(); }
});

it('rv-look-ready waits for a delayed shadow after the final environment frame', async () => {
  const ready = deferred<RVEmbedLookReadyDetail>();
  const events = vi.fn((detail: RVEmbedLookReadyDetail) => ready.resolve(detail));
  const viewer = await makeViewer(events);
  const pending = lifecycle.delayShadow(viewer);
  const hdr = lifecycle.delayEnvironment('/shadow-wait.hdr', viewer);
  const hdrApplied = deferred<void>();
  const render = viewer.renderer.render;
  const frames: Array<{ shadow: boolean; hdri: boolean }> = [];
  let texture: import('three').Texture;
  let current = viewer.scene.environment;
  Object.defineProperty(viewer.scene, 'environment', {
    configurable: true,
    get: () => current,
    set: (value: import('three').Texture | null) => {
      current = value;
      if (value === texture) hdrApplied.resolve();
    },
  });
  vi.spyOn(viewer.renderer, 'render').mockImplementation((scene, camera) => {
    render.call(viewer.renderer, scene, camera);
    if (scene === viewer.scene && viewer.scene.overrideMaterial === null) {
      frames.push({ shadow: !!scene.getObjectByName('__rv_embed_contact_shadow'), hdri: viewer.scene.environment === texture });
    }
  });
  viewer.setStudioLook(true, { environmentUrl: '/shadow-wait.hdr' });
  await lifecycle.wait('pending.started', () => pending.started);
  const startTicks = viewer.fixedTickCount;
  viewer.step(1 / 60, { render: false });
  expect(viewer.fixedTickCount).toBe(startTicks);
  await lifecycle.wait('hdr.started', () => hdr.started);
  const final = environmentResult(viewer);
  texture = final.handle.texture;
  hdr.resolve(final.handle);
  await lifecycle.wait('hdrApplied.promise', () => hdrApplied.promise);
  viewer.step(0);
  expect(events).not.toHaveBeenCalled();
  const shadow = await lifecycle.wait('shadowResult', () => shadowResult(viewer));
  pending.resolve(shadow.handle);
  expect(await lifecycle.wait('ready.promise', () => ready.promise)).toEqual({ quality: 'full', environment: 'hdri' });
  expect(frames.at(-1)).toEqual({ shadow: true, hdri: true });
  expect(events).toHaveBeenCalledTimes(1);
  viewer.step(1 / 60, { render: false });
  expect(viewer.fixedTickCount).toBe(startTicks + 1);
});

it('also waits for a delayed environment after the shadow is attached', async () => {
  const ready = deferred<RVEmbedLookReadyDetail>();
  const events = vi.fn((detail: RVEmbedLookReadyDetail) => ready.resolve(detail));
  const viewer = await makeViewer(events);
  const hdr = lifecycle.delayEnvironment('/environment-wait.hdr', viewer);
  const shadowAttached = deferred<void>();
  const add = viewer.scene.add;
  vi.spyOn(viewer.scene, 'add').mockImplementation(function (...objects) {
    const result = add.apply(viewer.scene, objects);
    if (objects.some(node => node.name === '__rv_embed_contact_shadow')) shadowAttached.resolve();
    return result;
  });
  viewer.setStudioLook(true, { environmentUrl: '/environment-wait.hdr' });
  await lifecycle.wait('hdr.started', () => hdr.started);
  await lifecycle.wait('shadowAttached.promise', () => shadowAttached.promise);
  expect(events).not.toHaveBeenCalled();
  const final = environmentResult(viewer);
  hdr.resolve(final.handle);
  await lifecycle.wait('ready.promise', () => ready.promise);
  expect(events).toHaveBeenCalledTimes(1);
});

it.each(['model', 'clear', 'dispose', 'context'] as const)('disposes a stale shadow result after %s without attaching it', async action => {
  const events = vi.fn();
  const viewer = await makeViewer(events);
  const resources = trackShadowTargets(viewer);
  const pending = lifecycle.delayShadow(viewer);
  viewer.setStudioLook(true);
  const signal = await lifecycle.wait('pending.started', () => pending.started);
  const late = await lifecycle.wait('shadowResult', () => shadowResult(viewer));
  const geometry = vi.spyOn(late.handle.plane.geometry, 'dispose');
  let replacement: Promise<unknown> | undefined;
  if (action === 'model') replacement = viewer.loadModel('shadow-replaced.glb', await lifecycle.wait('plainBytes', () => plainBytes()));
  else if (action === 'clear') viewer.clearStudioLook();
  else if (action === 'dispose') viewer.dispose();
  else viewer.suspendContext();
  expect(signal.aborted).toBe(true);
  pending.resolve(late.handle);
  await lifecycle.wait('late.disposed', () => late.disposed);
  await lifecycle.wait('replacement', () => replacement);
  expect(late.handle.plane.parent).toBeNull();
  expect(late.dispose).toHaveBeenCalledTimes(1);
  expect(geometry).toHaveBeenCalledTimes(1);
  expect(resources.disposed).toHaveLength(2);
  expect(resources.live.size).toBe(0);
  expect(events).not.toHaveBeenCalled();
});

it('disconnect disposes a pending shadow and its render targets', async () => {
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  try {
    element = createStudioElement();
    element.setAttribute('src', 'shadow-disconnect.glb');
    element.setAttribute('run', 'manual');
    element.setAttribute('quality', 'full');
    element.setAttribute('look', 'studio');
    element.setModelData(await lifecycle.wait('plainBytes', () => plainBytes()));
    let viewer!: RVEmbedViewer;
    element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => {
      viewer = event.detail.viewer;
    }) as EventListener);
    const ready = vi.fn();
    element.addEventListener('rv-look-ready', ready);
    const pending = lifecycle.delayShadow(element);
    lifecycle.append(element);
    await lifecycle.wait('viewer.play', () => element!.viewer.play());
    const signal = await lifecycle.wait('pending.started', () => pending.started);
    const targets = trackShadowTargets(viewer);
    const late = await lifecycle.wait('shadowResult', () => shadowResult(viewer));
    element.remove();
    pending.resolve(late.handle);
    await lifecycle.wait('late.disposed', () => late.disposed);
    expect(signal.aborted).toBe(true);
    expect(viewer.isDisposed).toBe(true);
    expect(ready).not.toHaveBeenCalled();
    expect(late.handle.plane.parent).toBeNull();
    expect(targets.live.size).toBe(0);
    expect(targets.disposed).toHaveLength(2);
  } finally { lifecycle.capture(); element?.remove(); mocks.restore(); }
});

it('context restoration re-bakes an already-final shadow and dispose returns resource counters to start', async () => {
  let ready = deferred<void>();
  const viewer = await makeViewer(() => ready.resolve());
  const before = { ...viewer.renderer.info.memory };
  const sharedPbr = sharedStudioPbrTexture(viewer);
  expect(before.textures).toBe(1);
  const pmrem = trackStudioTargets();
  const firstTargets = trackShadowTargets(viewer);
  viewer.setStudioLook(true);
  await lifecycle.wait('ready.promise', () => ready.promise);
  const first = viewer.scene.getObjectByName('__rv_embed_contact_shadow') as Mesh;
  const geometryDispose = vi.spyOn(first.geometry, 'dispose');
  expect(firstTargets.live.size).toBe(2);
  viewer.suspendContext();
  expect(firstTargets.live.size).toBe(0);
  expect(geometryDispose).toHaveBeenCalledTimes(1);
  ready = deferred<void>();
  viewer.resumeContext(document.createElement('canvas'));
  const targets = trackShadowTargets(viewer);
  await lifecycle.wait('ready.promise', () => ready.promise);
  const second = viewer.scene.getObjectByName('__rv_embed_contact_shadow');
  expect(second).toBeDefined();
  expect(second).not.toBe(first);
  expect(shadowLoader.bake).toHaveBeenCalledTimes(2);
  expect(targets.live.size).toBe(2);
  viewer.clearStudioLook();
  expect(targets.live.size).toBe(0);
  expect(pmrem.targets.size).toBe(0);
  expect(viewer.renderer.info.memory).toEqual(before);
  // Release only the identified Three.js singleton before discarding its allocation records.
  expect(sharedStudioPbrTexture(viewer)).toBe(sharedPbr);
  sharedPbr.dispose();
  expect(viewer.renderer.info.memory.textures).toBe(0);
  viewer.dispose();
  expect(viewer.renderer.info.memory.textures).toBe(0);
  expect(viewer.renderer.info.memory.geometries).toBe(0);
});

it.each(['full', 'reduced'] as const)('context restoration re-applies the explicit %s tier and its DPR cap', async quality => {
  let ready = deferred<RVEmbedLookReadyDetail>();
  const viewer = createStudioViewer({ quality, dprCap: 1.5, onLookReady: detail => ready.resolve(detail) });
  viewers.push(viewer);
  await viewer.loadModel('tier-restore.glb', await lifecycle.wait('plainBytes', () => plainBytes()));
  viewer.setStudioLook(true, { exposure: 1.6 });
  expect((await lifecycle.wait('ready.promise', () => ready.promise)).quality).toBe(quality);
  const ratio = viewer.renderer.getPixelRatio();
  viewer.suspendContext();
  ready = deferred<RVEmbedLookReadyDetail>();
  viewer.resumeContext(document.createElement('canvas'));
  expect((await lifecycle.wait('ready.promise', () => ready.promise)).quality).toBe(quality);
  expect(viewer.quality).toBe(quality);
  expect(viewer.renderer.getPixelRatio()).toBe(ratio);
  expect(viewer.renderer.shadowMap.enabled).toBe(quality === 'full');
  expect(viewer.scene.children.find(node => node instanceof DirectionalLight)?.castShadow).toBe(quality === 'full');
  expect(!!viewer.scene.getObjectByName('__rv_embed_contact_shadow')).toBe(quality === 'full');
  expect(viewer.renderer.toneMapping).toBe(NeutralToneMapping);
  expect(viewer.renderer.toneMappingExposure).toBe(1.6);
});

it('auto step-down disposes contact/key shadow targets, emits one observable FPS event, and survives restore', async () => {
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  const memory = Object.getOwnPropertyDescriptor(navigator, 'deviceMemory');
  Object.defineProperty(navigator, 'deviceMemory', { configurable: true, value: 16 });
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const ratios = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
  const documentHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value: 2 });
  try {
    element = createStudioElement();
    element.setAttribute('src', 'fps-step-down.glb');
    element.setAttribute('run', 'manual');
    element.setAttribute('look', 'studio');
    element.setAttribute('quality', 'auto');
    element.setAttribute('exposure', '1.4');
    element.setModelData(await lifecycle.wait('plainBytes', () => plainBytes()));
    let viewer!: RVEmbedViewer;
    let shadows!: ReturnType<typeof trackShadowTargets>;
    element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => {
      viewer = event.detail.viewer;
      shadows = trackShadowTargets(viewer);
    }) as EventListener);
    let ready = deferred<RVEmbedLookReadyDetail>();
    element.addEventListener('rv-look-ready', ((event: CustomEvent<RVEmbedLookReadyDetail>) => ready.resolve(event.detail)) as EventListener);
    const changes = vi.fn();
    element.addEventListener('rv-quality-change', changes);
    const pmrem = trackStudioTargets();
    const documentAdd = vi.spyOn(document, 'addEventListener');
    const documentRemove = vi.spyOn(document, 'removeEventListener');
    lifecycle.append(element);
    await lifecycle.wait('viewer.play', () => element!.viewer.play());
    expect(await lifecycle.wait('ready.promise', () => ready.promise)).toEqual({ quality: 'full', environment: 'fallback' });
    const qualityVisibility = documentAdd.mock.calls.filter(([type]) => type === 'visibilitychange').at(-1)![1];
    const environment = viewer.scene.environment;
    const sun = viewer.scene.children.find(node => node instanceof DirectionalLight) as DirectionalLight;
    expect(sun.shadow.map).not.toBeNull();
    const keyDispose = vi.spyOn(sun.shadow.map!, 'dispose');
    const contact = viewer.scene.getObjectByName('__rv_embed_contact_shadow') as Mesh;
    const geometryDispose = vi.spyOn(contact.geometry, 'dispose');
    expect(shadows.live.size).toBe(2);
    expect(viewer.renderer.getPixelRatio()).toBe(1.5);
    now = 1000;
    viewer.step(0); // Warm-up ends; the real completion counter is the baseline.
    // Each excluded interval contains both elapsed time and executed renders.
    for (const state of ['pause', 'hidden', 'scroll'] as const) {
      if (state === 'scroll') viewer.setScrollPerformanceMode(true);
      else viewer.setPaused(state, true);
      const hidden = Object.getOwnPropertyDescriptor(document, 'hidden');
      if (state === 'hidden') {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }
      now += 20000;
      viewer.step(0);
      if (state === 'hidden') {
        if (hidden) Object.defineProperty(document, 'hidden', hidden);
        else Reflect.deleteProperty(document, 'hidden');
        document.dispatchEvent(new Event('visibilitychange'));
      }
      if (state === 'scroll') viewer.setScrollPerformanceMode(false);
      else viewer.setPaused(state, false);
      expect(changes).not.toHaveBeenCalled();
    }
    // The probe unit tests cover the exact 40/45 FPS boundary. Two real GPU
    // completions cover this integration window without queuing 80 shadowed frames.
    for (let frame = 0; frame < 2; frame++) { now += 1000; viewer.step(0); }
    expect(viewer.quality).toBe('reduced');
    expect(changes).toHaveBeenCalledTimes(1);
    expect(documentRemove).toHaveBeenCalledWith('visibilitychange', qualityVisibility);
    const event = changes.mock.calls[0][0] as CustomEvent;
    expect(event.detail).toEqual({ quality: 'reduced', reason: 'fps' });
    expect(event.bubbles).toBe(true);
    expect(event.composed).toBe(true);
    expect(shadows.disposed).toHaveLength(2);
    expect(shadows.live.size).toBe(0);
    expect(geometryDispose).toHaveBeenCalledTimes(1);
    expect(keyDispose).toHaveBeenCalledTimes(1);
    expect(sun.shadow.map).toBeNull();
    expect(viewer.renderer.shadowMap.enabled).toBe(false);
    expect(sun.castShadow).toBe(false);
    expect(viewer.renderer.getPixelRatio()).toBe(1);
    expect(viewer.scene.environment).toBe(environment);
    expect(pmrem.targets.size).toBe(1);
    expect(viewer.renderer.toneMapping).toBe(NeutralToneMapping);
    expect(viewer.renderer.toneMappingExposure).toBe(1.4);
    // Cross another complete measurement window with real rendered frames,
    // proving the finished sampler stays detached without 240 redundant draws.
    for (let frame = 0; frame < 3; frame++) { now += 800; viewer.step(0); }
    expect(viewer.quality).toBe('reduced');
    expect(changes).toHaveBeenCalledTimes(1);
    expect(element.suspendManagedContext()).toBe(true);
    ready = deferred<RVEmbedLookReadyDetail>();
    expect(element.resumeManagedContext()).toBe(true);
    expect(await lifecycle.wait('ready.promise', () => ready.promise)).toEqual({ quality: 'reduced', environment: 'fallback' });
    expect(viewer.renderer.shadowMap.enabled).toBe(false);
    expect(viewer.renderer.getPixelRatio()).toBe(1);
    expect(shadowLoader.bake).toHaveBeenCalledTimes(1);
    expect(changes).toHaveBeenCalledTimes(1);
    element.remove();
    expect(pmrem.targets.size).toBe(0);
    expect(pmrem.textures.size).toBe(0);
  } finally {
    lifecycle.capture();
    element?.remove(); mocks.restore();
    if (documentHidden) Object.defineProperty(document, 'hidden', documentHidden);
    else Reflect.deleteProperty(document, 'hidden');
    if (memory) Object.defineProperty(navigator, 'deviceMemory', memory);
    else Reflect.deleteProperty(navigator, 'deviceMemory');
    if (ratios) Object.defineProperty(globalThis, 'devicePixelRatio', ratios);
    else Reflect.deleteProperty(globalThis, 'devicePixelRatio');
  }
});
