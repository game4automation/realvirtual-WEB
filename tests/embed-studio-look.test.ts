// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ACESFilmicToneMapping, AmbientLight, BasicShadowMap, BoxGeometry, DataTexture, DirectionalLight, Mesh, MeshStandardMaterial, NeutralToneMapping, PMREMGenerator, Texture } from 'three';
import { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import { defineRVEmbedElement, type RVEmbedLookReadyDetail } from '../src/embed/rv-embed-element';
import { loadEmbedEnvironment } from '../src/embed/rv-embed-environment';
import { createStudioViewer, createStudioElement, installStudioBrowserMocks, installStudioTestHarness, plainBytes, sharedStudioPbrTexture, deferred, disposeStudioFixtureResources, tinyHdr, trackStudioTargets } from './helpers/embed-studio-fixture';

beforeEach(() => installStudioTestHarness());

afterEach(() => {
  try { disposeStudioFixtureResources(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

it('restores studio after renderer replacement and removes ground on disable', async () => {
  const viewer = createStudioViewer({ quality: 'full' });
  try {
    await viewer.loadModel('studio.glb', await plainBytes());
    const hidden = new Mesh(new BoxGeometry(100, 100, 100), new MeshStandardMaterial());
    hidden.position.set(10000, 10000, 10000); hidden.visible = false;
    viewer.loadResult!.root.add(hidden);
    viewer.setStudioLook(true);
    const ground = viewer.scene.getObjectByName('__rv_embed_studio_ground') as Mesh;
    ground.geometry.computeBoundingBox();
    expect(ground.geometry.boundingBox!.max.x).toBeLessThan(10);
    expect(viewer.scene.environment).not.toBeNull();
    expect(viewer.scene.getObjectByName('__rv_embed_studio_ground')?.receiveShadow).toBe(true);
    viewer.suspendContext(); viewer.resumeContext(document.createElement('canvas'));
    expect(viewer.scene.environment).not.toBeNull();
    viewer.setStudioLook(false);
    expect(viewer.scene.environment).toBeNull();
    expect(viewer.scene.getObjectByName('__rv_embed_studio_ground')).toBeUndefined();
    viewer.loadResult!.root.visible = false; viewer.setStudioLook(true);
    expect(viewer.scene.environment).toBeNull();
  } finally { viewer.dispose(); }
});

it('defaults to Neutral, accepts exposure and ACES, and restores prior renderer and scene state', async () => {
  const viewer = createStudioViewer({ quality: 'full' });
  const previous = new Texture();
  try {
    await viewer.loadModel('studio-options.glb', await plainBytes());
    viewer.scene.environment = previous;
    viewer.scene.environmentIntensity = 0.3;
    viewer.renderer.toneMappingExposure = 1.8;
    viewer.renderer.shadowMap.type = BasicShadowMap;
    viewer.renderer.shadowMap.autoUpdate = false;
    const sun = viewer.scene.children.find(node => node instanceof DirectionalLight) as DirectionalLight;
    const ambient = viewer.scene.children.find(node => node instanceof AmbientLight) as AmbientLight;
    sun.intensity = 0.8;
    sun.position.set(1, 2, 3);
    sun.target.position.set(4, 5, 6);
    sun.shadow.bias = 0.07;
    const shadow = sun.shadow;
    ambient.intensity = 0.4;
    viewer.setStudioLook(true, { exposure: 1.25 });
    expect(viewer.renderer.toneMapping).toBe(NeutralToneMapping);
    expect(viewer.renderer.toneMappingExposure).toBe(1.25);
    viewer.clearStudioLook();
    expect(viewer.scene.environment).toBe(previous);
    expect(viewer.scene.environmentIntensity).toBe(0.3);
    expect(viewer.renderer.toneMapping).toBe(ACESFilmicToneMapping);
    expect(viewer.renderer.toneMappingExposure).toBe(1.8);
    expect(viewer.renderer.shadowMap.enabled).toBe(false);
    expect(viewer.renderer.shadowMap.type).toBe(BasicShadowMap);
    expect(viewer.renderer.shadowMap.autoUpdate).toBe(false);
    expect(sun.intensity).toBe(0.8);
    expect(sun.position.toArray()).toEqual([1, 2, 3]);
    expect(sun.target.position.toArray()).toEqual([4, 5, 6]);
    expect(sun.shadow).toBe(shadow);
    expect(sun.shadow.bias).toBe(0.07);
    expect(ambient.intensity).toBe(0.4);
    viewer.setStudioLook(true, { toneMapping: 'aces' });
    expect(viewer.renderer.toneMapping).toBe(ACESFilmicToneMapping);
    expect(viewer.renderer.toneMappingExposure).toBe(1);
  } finally { viewer.dispose(); previous.dispose(); }
});

it('uses exposure 1.0 and one warning for each invalid value, including non-finite numbers', async () => {
  const viewer = createStudioViewer({ quality: 'full' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await viewer.loadModel('studio-invalid-exposure.glb', await plainBytes());
    for (const exposure of [NaN, Infinity, -Infinity, 0, 0.09, 4.01]) {
      warn.mockClear();
      viewer.setStudioLook(true, { exposure });
      expect(viewer.renderer.toneMappingExposure).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
    }
    for (const exposure of [0.1, 4]) {
      warn.mockClear();
      viewer.setStudioLook(true, { exposure });
      expect(viewer.renderer.toneMappingExposure).toBe(exposure);
      expect(warn).not.toHaveBeenCalled();
    }
  } finally { viewer.dispose(); }
});

it('frees the fallback PMREM target and attachment exactly once on clear', async () => {
  const viewer = createStudioViewer({ quality: 'full' });
  try {
    await viewer.loadModel('studio-pmrem.glb', await plainBytes());
    const textureCount = viewer.renderer.info.memory.textures;
    const resources = trackStudioTargets();
    viewer.setStudioLook(true);
    expect(resources.targets.size).toBe(1);
    viewer.clearStudioLook();
    viewer.clearStudioLook();
    expect(resources.disposed).toHaveLength(1);
    expect(resources.targets.size).toBe(0);
    expect(resources.textures.size).toBe(0);
    expect(viewer.renderer.info.memory.textures).toBe(textureCount);
  } finally { viewer.dispose(); }
});

it('renders the fallback before requesting HDR and reports HDR only after its final frame', async () => {
  const ready = deferred<RVEmbedLookReadyDetail>();
  const viewer = createStudioViewer({ quality: 'full', onLookReady: ready.resolve });
  const response = deferred<Response>();
  const requested = deferred<void>();
  const textureCount = viewer.renderer.info.memory.textures;
  try {
    await viewer.loadModel('studio-hdr.glb', await plainBytes());
    const sharedPbr = sharedStudioPbrTexture(viewer);
    expect(viewer.renderer.info.memory.textures).toBe(textureCount + 1);
    const fallbackFrames = viewer.renderedFrames;
    const render = vi.spyOn(viewer.renderer, 'render');
    vi.stubGlobal('fetch', vi.fn(() => {
      expect(render).toHaveBeenCalled();
      expect(viewer.renderedFrames).toBeGreaterThan(fallbackFrames);
      expect(viewer.scene.environment).not.toBeNull();
      requested.resolve();
      return response.promise;
    }));
    const resources = trackStudioTargets();
    const sourceDispose = vi.spyOn(DataTexture.prototype, 'dispose');
    viewer.setStudioLook(true, { environmentUrl: '/studio.hdr', exposure: 1.4 });
    const fallback = viewer.scene.environment;
    await requested.promise;
    const frames = render.mock.calls.length;
    response.resolve(new Response(tinyHdr()));
    expect(await ready.promise).toEqual({ quality: 'full', environment: 'hdri' });
    expect(viewer.scene.environment).not.toBe(fallback);
    expect(render.mock.calls.length).toBeGreaterThan(frames);
    expect(sourceDispose).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    // The first model frame uploads Three.js's shared DFG_LUT. It is the
    // exact renderer-owned singleton, not an HDR, fallback or shadow texture.
    expect(sharedStudioPbrTexture(viewer)).toBe(sharedPbr);
    sharedPbr.dispose();
    viewer.dispose();
    expect(resources.targets.size).toBe(0);
    expect(resources.textures.size).toBe(0);
    expect(viewer.renderer.info.memory.textures).toBe(textureCount);
  } finally { viewer.dispose(); }
});

it('keeps the fallback on HDR 404 and emits one bubbling/composed rv-look-ready after rendering', async () => {
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  const element = createStudioElement();
  const ready = deferred<CustomEvent<RVEmbedLookReadyDetail>>();
  let nextLook = deferred<void>();
  const response = deferred<Response>();
  const requested = deferred<void>();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const apply = vi.spyOn(RVEmbedViewer.prototype, 'setStudioLook');
  try {
    element.setAttribute('run', 'manual');
    element.setAttribute('src', 'studio-404.glb');
    element.setAttribute('quality', 'full');
    element.setAttribute('look', 'studio');
    element.setAttribute('environment', '/missing.hdr');
    element.setAttribute('exposure', '1.3');
    element.setModelData(await plainBytes());
    const events: CustomEvent<RVEmbedLookReadyDetail>[] = [];
    element.addEventListener('rv-look-ready', ((event: CustomEvent<RVEmbedLookReadyDetail>) => {
      events.push(event); ready.resolve(event); nextLook.resolve();
    }) as EventListener);
    vi.stubGlobal('fetch', vi.fn(() => { requested.resolve(); return response.promise; }));
    document.body.append(element);
    let engine!: RVEmbedViewer;
    element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => {
      engine = event.detail.viewer;
    }) as EventListener);
    await element.viewer.play();
    expect(apply).toHaveBeenCalledTimes(1);
    await requested.promise;
    warn.mockClear();
    expect(events).toHaveLength(0);
    const fallback = engine.scene.environment;
    const render = vi.spyOn(engine.renderer, 'render');
    response.resolve(new Response(null, { status: 404 }));
    const event = await ready.promise;
    expect(render).toHaveBeenCalled();
    expect(event.detail).toEqual({ quality: 'full', environment: 'fallback' });
    expect(event.bubbles).toBe(true);
    expect(event.composed).toBe(true);
    expect(engine.scene.environment).toBe(fallback);
    expect(engine.renderer.toneMappingExposure).toBe(1.3);
    expect(warn).toHaveBeenCalledTimes(1);
    engine.step(0);
    expect(events).toHaveLength(1);
    nextLook = deferred<void>();
    element.setAttribute('environment', '');
    await nextLook.promise;
    expect(apply).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(2);
    nextLook = deferred<void>();
    element.setAttribute('exposure', 'NaN');
    await nextLook.promise;
    expect(apply).toHaveBeenCalledTimes(3);
    expect(engine.renderer.toneMappingExposure).toBe(1);
    expect(events).toHaveLength(3);
    expect(warn).toHaveBeenCalledTimes(2);
    element.removeAttribute('look');
    element.setAttribute('exposure', '2');
    expect(events).toHaveLength(3);
    element.setAttribute('look', 'unknown');
    expect(engine.scene.environment).toBeNull();
    expect(warn).toHaveBeenCalledTimes(3);
  } finally { element.remove(); mocks.restore(); }
});

it('aborts a delayed HDR body without allocating a texture or target', async () => {
  const viewer = createStudioViewer({ quality: 'full' });
  const body = deferred<ArrayBuffer>();
  const reading = deferred<void>();
  const controller = new AbortController();
  try {
    const resources = trackStudioTargets();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      arrayBuffer: () => { reading.resolve(); return body.promise; },
    })));
    const loading = loadEmbedEnvironment(viewer.renderer, '/delayed.hdr', controller.signal);
    await reading.promise;
    controller.abort();
    body.resolve(tinyHdr());
    await expect(loading).rejects.toMatchObject({ name: 'AbortError' });
    expect(resources.targets.size).toBe(0);
    expect(resources.textures.size).toBe(0);
  } finally { viewer.dispose(); }
});

it('disposes the source texture and generator when PMREM conversion fails', async () => {
  const viewer = createStudioViewer({ quality: 'full' });
  try {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(tinyHdr())));
    const sourceDispose = vi.spyOn(DataTexture.prototype, 'dispose');
    const generatorDispose = vi.spyOn(PMREMGenerator.prototype, 'dispose');
    vi.spyOn(PMREMGenerator.prototype, 'fromEquirectangular').mockImplementation(() => {
      throw new Error('conversion failed');
    });
    await expect(loadEmbedEnvironment(viewer.renderer, '/error.hdr', new AbortController().signal))
      .rejects.toThrow('conversion failed');
    expect(sourceDispose).toHaveBeenCalledTimes(1);
    expect(generatorDispose).toHaveBeenCalledTimes(1);
  } finally { viewer.dispose(); }
});

it('frees a completed PMREM target when the signal aborts before delivery', async () => {
  const viewer = createStudioViewer({ quality: 'full' });
  const controller = new AbortController();
  try {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(tinyHdr())));
    const disposed = vi.fn();
    const textureCount = viewer.renderer.info.memory.textures;
    const original = PMREMGenerator.prototype.fromEquirectangular;
    vi.spyOn(PMREMGenerator.prototype, 'fromEquirectangular').mockImplementation(function (this: PMREMGenerator, ...args) {
      const target = original.apply(this, args);
      target.addEventListener('dispose', disposed);
      controller.abort();
      return target;
    });
    await expect(loadEmbedEnvironment(viewer.renderer, '/aborted.hdr', controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(viewer.renderer.info.memory.textures).toBe(textureCount);
  } finally { viewer.dispose(); }
});
