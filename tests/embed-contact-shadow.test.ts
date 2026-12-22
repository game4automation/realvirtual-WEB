// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Box3, Color, Mesh, MeshBasicMaterial, PlaneGeometry, Raycaster, ShaderMaterial, Vector3, Vector4, WebGLRenderTarget } from 'three';
import type { RVEmbedLookReadyDetail } from '../src/embed/rv-embed-viewer';
import { computeContentBoundsInto } from '../src/core/engine/rv-scene-scale';
import { createStudioViewer, createStudioElement, installStudioBrowserMocks, installStudioTestHarness, plainBytes, deferred, disposeStudioFixtureResources, tinyHdr, trackShadowTargets } from './helpers/embed-studio-fixture';
import { defineRVEmbedElement } from '../src/embed/rv-embed-element';

const shadowImports = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('../src/embed/rv-embed-look-imports', () => ({ importEmbedContactShadow: shadowImports.load }));

beforeEach(async () => {
  installStudioTestHarness();
  const actual = await vi.importActual<typeof import('../src/embed/rv-embed-look-imports')>('../src/embed/rv-embed-look-imports');
  shadowImports.load.mockReset().mockImplementation(actual.importEmbedContactShadow);
});

afterEach(() => {
  try { disposeStudioFixtureResources(); }
  finally {
    shadowImports.load.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

async function model(onLookReady?: (detail: RVEmbedLookReadyDetail) => void) {
  const viewer = createStudioViewer({ quality: 'full', onLookReady });
  await viewer.loadModel('contact-shadow.glb', await plainBytes());
  return viewer;
}

it('does not import the lazy module when contactShadow is false', async () => {
  const imported = shadowImports.load;
  const ready = deferred<RVEmbedLookReadyDetail>();
  const viewer = createStudioViewer({ quality: 'full', onLookReady: ready.resolve });
  await viewer.loadModel('no-contact-shadow.glb', await plainBytes());
  viewer.setStudioLook(true, { contactShadow: false });
  await ready.promise;
  expect(imported).not.toHaveBeenCalled();
  expect(viewer.scene.getObjectByName('__rv_embed_contact_shadow')).toBeUndefined();
  // The positive control proves this spy observes the real dynamic import boundary.
  // Module evaluation itself is cached by native browser ESM across tests, so a
  // fresh doMock factory cannot serve as a per-test import-request counter.
  const full = deferred<void>();
  const fullViewer = createStudioViewer({ quality: 'full', onLookReady: () => full.resolve() });
  await fullViewer.loadModel('with-contact-shadow.glb', await plainBytes());
  fullViewer.setStudioLook(true);
  await full.promise;
  expect(imported).toHaveBeenCalledTimes(1);
});

it('quality="reduced" never imports the contact-shadow chunk even with the default studio options', async () => {
  const imported = shadowImports.load;
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  const element = createStudioElement();
  try {
    const ready = deferred<RVEmbedLookReadyDetail>();
    const events = vi.fn((event: Event) => ready.resolve((event as CustomEvent<RVEmbedLookReadyDetail>).detail));
    element.setAttribute('run', 'manual');
    element.setAttribute('src', 'reduced-no-shadow.glb');
    element.setAttribute('look', 'studio');
    element.setAttribute('quality', 'reduced');
    element.setModelData(await plainBytes());
    element.addEventListener('rv-look-ready', events);
    document.body.append(element);
    await element.viewer.play();
    expect(await ready.promise).toEqual({ quality: 'reduced', environment: 'fallback' });
    expect(events).toHaveBeenCalledTimes(1);
    expect(imported).not.toHaveBeenCalled();
    const full = deferred<void>();
    const viewer = createStudioViewer({ quality: 'full', onLookReady: () => full.resolve() });
    await viewer.loadModel('reduced-import-positive-control.glb', await plainBytes());
    viewer.setStudioLook(true);
    await full.promise;
    expect(imported).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(1);
  } finally { element.remove(); mocks.restore(); }
});

it('draws exactly one unpickable plane below the model without affecting camera-fit bounds', async () => {
  let ready = deferred<RVEmbedLookReadyDetail>();
  const viewer = await model(detail => ready.resolve(detail));
  const box = computeContentBoundsInto(viewer.scene, new Box3()).clone();
  const resources = trackShadowTargets(viewer);
  const framePlanes: number[] = [];
  const render = viewer.renderer.render;
  vi.spyOn(viewer.renderer, 'render').mockImplementation((scene, camera) => {
    if (scene === viewer.scene && viewer.scene.overrideMaterial === null) {
      framePlanes.push(scene.children.filter(node => node.name === '__rv_embed_contact_shadow').length);
    }
    render.call(viewer.renderer, scene, camera);
  });
  viewer.setStudioLook(true, { shadowOpacity: 0.35 });
  expect(await ready.promise).toEqual({ quality: 'full', environment: 'fallback' });
  const planes = viewer.scene.children.filter(node => node.name === '__rv_embed_contact_shadow');
  expect(planes).toHaveLength(1);
  const plane = planes[0] as Mesh<PlaneGeometry, MeshBasicMaterial>;
  expect(plane.position.y).toBeLessThan(box.min.y);
  expect(box.min.y - plane.position.y).toBeLessThan(box.getSize(new Vector3()).length() * 0.001);
  expect(plane.material.depthWrite).toBe(false);
  expect(plane.material.transparent).toBe(true);
  expect(plane.material.opacity).toBe(0.35);
  expect(plane.material.color.getHex()).toBe(0);
  const image: unknown = plane.material.alphaMap?.image;
  if (typeof image !== 'object' || image === null || !('width' in image)) {
    throw new Error('Expected a contact-shadow texture image with a width');
  }
  expect(image.width).toBe(256);
  expect(framePlanes.at(-1)).toBe(1);
  expect(computeContentBoundsInto(viewer.scene, new Box3()).equals(box)).toBe(true);
  const ray = new Raycaster(plane.position.clone().add(new Vector3(0, 1, 0)), new Vector3(0, -1, 0));
  expect(ray.intersectObject(plane)).toEqual([]);
  const out = { point: new Vector3(), distance: 0, path: null, blocked: false };
  const origin = new Vector3(box.max.x + box.getSize(new Vector3()).x * 0.01, box.min.y + 1, plane.position.z);
  expect(viewer.raycastManager!.raycastSurfaceAlong(origin, new Vector3(0, -1, 0), out)).toBe(false);
  expect(viewer.raycastManager!.raycastRay(origin, new Vector3(0, -1, 0))).toBeNull();
  const geometryDispose = vi.spyOn(plane.geometry, 'dispose');
  const materialDispose = vi.spyOn(plane.material, 'dispose');
  const blurDisposed: ShaderMaterial[] = [];
  const disposeShader = ShaderMaterial.prototype.dispose;
  vi.spyOn(ShaderMaterial.prototype, 'dispose').mockImplementation(function (this: ShaderMaterial) {
    if (this.uniforms.direction && this.uniforms.source) blurDisposed.push(this);
    disposeShader.call(this);
  });
  expect(resources.live.size).toBe(2);
  const frames = framePlanes.length;
  viewer.step(1 / 60);
  expect(framePlanes).toHaveLength(frames + 1);
  expect(resources.targets.size).toBe(2);
  await viewer.loadModel('next-contact-model.glb', await plainBytes());
  expect(plane.parent).toBeNull();
  expect(geometryDispose).toHaveBeenCalledTimes(1);
  expect(materialDispose).toHaveBeenCalledTimes(1);
  expect(resources.disposed).toHaveLength(2);
  expect(resources.live.size).toBe(0);
  expect(blurDisposed).toHaveLength(2);
  expect(new Set(blurDisposed).size).toBe(2);
  ready = deferred<RVEmbedLookReadyDetail>();
  viewer.setStudioLook(true);
  await ready.promise;
  expect(viewer.scene.children.filter(node => node.name === '__rv_embed_contact_shadow')).toHaveLength(1);
});

it.each([false, true].flatMap(fail => [1, 2].flatMap(pixelRatio => [false, true].map(bound => ({ fail, pixelRatio, bound })))))
('restores capture state and helper visibility even when rendering throws ($fail), DPR $pixelRatio, target $bound', async ({ fail, pixelRatio, bound }) => {
  const { bakeEmbedContactShadow } = await vi.importActual<typeof import('../src/embed/rv-embed-contact-shadow')>('../src/embed/rv-embed-contact-shadow');
  const viewer = await model();
  viewer.setStudioLook(true, { contactShadow: false });
  const renderer = viewer.renderer;
  const ground = viewer.scene.getObjectByName('__rv_embed_studio_ground')!;
  const modelNode = viewer.loadResult!.root;
  const mask = modelNode.layers.mask;
  const visible = modelNode.visible;
  const target = new WebGLRenderTarget(32, 32);
  const background = new Color(0x123456);
  const override = new MeshBasicMaterial();
  viewer.scene.background = background;
  viewer.scene.overrideMaterial = override;
  renderer.setPixelRatio(pixelRatio);
  renderer.setRenderTarget(null);
  renderer.setViewport(2, 3, 20, 21);
  renderer.setScissor(4, 5, 15, 16);
  renderer.setScissorTest(true);
  target.viewport.set(1, 2, 28, 27);
  target.scissor.set(3, 4, 22, 23);
  target.scissorTest = false;
  if (bound) renderer.setRenderTarget(target);
  const context = renderer.getContext();
  const activeViewport = Array.from(context.getParameter(context.VIEWPORT) as Int32Array);
  const activeScissor = Array.from(context.getParameter(context.SCISSOR_BOX) as Int32Array);
  const activeScissorTest = context.isEnabled(context.SCISSOR_TEST);
  const face = renderer.getActiveCubeFace();
  const mip = renderer.getActiveMipmapLevel();
  renderer.setClearColor(0x987654, 0.4);
  renderer.autoClear = false;
  renderer.autoClearColor = false;
  renderer.autoClearDepth = false;
  renderer.xr.enabled = true;
  const sceneLayers = viewer.scene.layers.mask;
  const shadow = { ...renderer.shadowMap };
  const resources = trackShadowTargets(viewer);
  const render = renderer.render;
  vi.spyOn(renderer, 'render').mockImplementation((scene, camera) => {
    if (scene === viewer.scene) {
      expect(ground.visible).toBe(false);
      expect(modelNode.visible).toBe(visible);
      expect(modelNode.layers.mask).toBe(mask);
      if (fail) throw new Error('mask render failed');
    }
    render.call(renderer, scene, camera);
  });
  try {
    const bake = () => bakeEmbedContactShadow(renderer, viewer.scene,
      computeContentBoundsInto(modelNode, new Box3()), [ground], 0.22, 1, new AbortController().signal);
    if (fail) expect(bake).toThrow('mask render failed');
    else { const result = bake(); result.dispose(); result.dispose(); }
    expect(renderer.getRenderTarget()).toBe(bound ? target : null);
    expect(renderer.getActiveCubeFace()).toBe(face);
    expect(renderer.getActiveMipmapLevel()).toBe(mip);
    expect(renderer.getPixelRatio()).toBe(pixelRatio);
    expect(Array.from(context.getParameter(context.VIEWPORT) as Int32Array)).toEqual(activeViewport);
    expect(Array.from(context.getParameter(context.SCISSOR_BOX) as Int32Array)).toEqual(activeScissor);
    expect(context.isEnabled(context.SCISSOR_TEST)).toBe(activeScissorTest);
    expect(target.viewport.toArray()).toEqual([1, 2, 28, 27]);
    expect(target.scissor.toArray()).toEqual([3, 4, 22, 23]);
    expect(target.scissorTest).toBe(false);
    expect(renderer.getViewport(new Vector4()).toArray()).toEqual([2, 3, 20, 21]);
    expect(renderer.getScissor(new Vector4()).toArray()).toEqual([4, 5, 15, 16]);
    expect(renderer.getScissorTest()).toBe(true);
    expect(renderer.getClearColor(new Color()).getHex()).toBe(0x987654);
    expect(renderer.getClearAlpha()).toBe(0.4);
    expect(renderer.autoClear).toBe(false);
    expect(renderer.autoClearColor).toBe(false);
    expect(renderer.autoClearDepth).toBe(false);
    expect(renderer.xr.enabled).toBe(true);
    expect(viewer.scene.layers.mask).toBe(sceneLayers);
    expect(viewer.scene.background).toBe(background);
    expect(viewer.scene.overrideMaterial).toBe(override);
    expect(ground.visible).toBe(true);
    expect(renderer.shadowMap.enabled).toBe(shadow.enabled);
    expect(renderer.shadowMap.autoUpdate).toBe(shadow.autoUpdate);
    expect(renderer.shadowMap.needsUpdate).toBe(shadow.needsUpdate);
    expect(resources.live.size).toBe(0);
    expect(resources.disposed).toHaveLength(fail ? 1 : 2);
  } finally {
    renderer.setRenderTarget(null);
    target.dispose(); override.dispose();
    viewer.scene.overrideMaterial = null;
  }
});

it.each(['import', 'bake'] as const)('settles a rejected contact-shadow %s once, then waits for HDR and renders readiness', async failure => {
  const response = deferred<Response>();
  const requested = deferred<void>();
  const unavailable = deferred<void>();
  const ready = deferred<RVEmbedLookReadyDetail>();
  const events = vi.fn((detail: RVEmbedLookReadyDetail) => ready.resolve(detail));
  const error = new Error(`contact-shadow ${failure} failed`);
  const bake = vi.fn(() => { throw error; });
  // Reject a fresh import promise, rather than replacing a native ESM module
  // that an earlier positive control has already evaluated and cached.
  if (failure === 'import') shadowImports.load.mockRejectedValueOnce(error);
  else shadowImports.load.mockResolvedValueOnce({ bakeEmbedContactShadow: bake });
  const viewer = await model(events);
  vi.stubGlobal('fetch', vi.fn(() => { requested.resolve(); return response.promise; }));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => unavailable.resolve());
  viewer.setStudioLook(true, { environmentUrl: '/shadow-failure.hdr', exposure: 1.3 });
  await requested.promise;
  await unavailable.promise;
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain('contact shadow unavailable');
  expect(warn.mock.calls[0][1]).toBe(error);
  expect(shadowImports.load).toHaveBeenCalledTimes(1);
  expect(bake).toHaveBeenCalledTimes(failure === 'bake' ? 1 : 0);
  expect(events).not.toHaveBeenCalled();
  expect(viewer.scene.getObjectByName('__rv_embed_contact_shadow')).toBeUndefined();
  const frames = viewer.renderedFrames;
  response.resolve(new Response(tinyHdr()));
  expect(await ready.promise).toEqual({ quality: 'full', environment: 'hdri' });
  expect(viewer.renderedFrames).toBeGreaterThan(frames);
  expect(viewer.renderer.toneMappingExposure).toBe(1.3);
  expect(events).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);
  const ticks = viewer.fixedTickCount;
  viewer.step(1 / 60, { render: false });
  expect(viewer.fixedTickCount).toBe(ticks + 1);
  expect(events).toHaveBeenCalledTimes(1);
});
