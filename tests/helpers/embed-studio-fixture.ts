// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { BoxGeometry, DataTexture, Group, Mesh, MeshStandardMaterial, PMREMGenerator, type DirectionalLight, type Texture, type WebGLRenderTarget, type WebGLRenderer } from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { vi } from 'vitest';
import type { RVEmbedEnvironment } from '../../src/embed/rv-embed-environment';
import { RVEmbedViewer, type RVEmbedOptions } from '../../src/embed/rv-embed-viewer';
import type { RVEmbedElement } from '../../src/embed/rv-embed-element';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { installEmbedBrowserMocks } from '../embed-test-kit';

// Capture native methods before any test installs a prototype spy. Re-entering
// this fixture must never wrap an earlier tracker or a mock with its own body.
const fromScene = PMREMGenerator.prototype.fromScene;
const fromHdr = PMREMGenerator.prototype.fromEquirectangular;
const fixtureResources = new Set<() => void>();
const fixtureRenderers = new Set<WebGLRenderer>();
let plainModelBytes: Promise<ArrayBuffer> | undefined;

/** One serialization per file; every production load receives independent bytes. */
export function plainBytes(): Promise<ArrayBuffer> {
  plainModelBytes ??= (async () => {
    const root = new Group();
    root.name = 'Plain';
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0x884422 }));
    mesh.name = 'box';
    root.add(mesh);
    try { return await objectToGlb(root); }
    finally { mesh.geometry.dispose(); mesh.material.dispose(); }
  })();
  return plainModelBytes.then(bytes => bytes.slice(0));
}

/** Exercise native PMREM rendering at its minimum supported cube size. */
function smallFromScene(this: PMREMGenerator, ...args: Parameters<PMREMGenerator['fromScene']>) {
  const [scene, sigma, near, far, options] = args;
  return fromScene.call(this, scene, sigma, near, far, { ...options, size: 16 });
}

/** Track every renderer, including a synthetic restore whose old context stays live. */
function trackViewer(viewer: RVEmbedViewer): void {
  const renderer = viewer.renderer;
  if (fixtureRenderers.has(renderer)) return;
  fixtureRenderers.add(renderer);
  // Fixed updates in these suites are explicit too; no worker clock should
  // advance simulation while a test owns a pending environment/shadow gate.
  viewer.loop.backgroundClockEnabled = false;
  const forceContextLoss = renderer.forceContextLoss.bind(renderer);
  fixtureResources.add(() => {
    try { viewer.dispose(); }
    finally {
      // The native method was captured before a test can suppress context loss.
      // Always release the old renderer too, even when viewer.renderer changed.
      if (!renderer.getContext().isContextLost()) {
        try { renderer.dispose(); }
        finally { forceContextLoss(); }
      }
    }
  });
  const renderShadows = renderer.shadowMap.render;
  vi.spyOn(renderer.shadowMap, 'render').mockImplementation(function (...args) {
    for (const light of args[0]) {
      const shadow = (light as DirectionalLight).shadow;
      if (shadow) shadow.mapSize.set(Math.min(shadow.mapSize.x, 128), Math.min(shadow.mapSize.y, 128));
    }
    renderShadows.apply(renderer.shadowMap, args);
  });
}

/** Small real GPU fixtures; only allocation sizes unrelated to these assertions change. */
export function installStudioTestHarness(onLoad?: (viewer: RVEmbedViewer) => void): void {
  // These suites advance the engine through step()/onRender and explicit
  // context events. Do not also queue uncontrolled animation frames while a
  // deterministic HDR/shadow gate is held, especially across four GPU workers.
  let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => ++frameId));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const load = RVEmbedViewer.prototype.loadModel;
  vi.spyOn(RVEmbedViewer.prototype, 'loadModel').mockImplementation(function (this: RVEmbedViewer, ...args) {
    trackViewer(this);
    onLoad?.(this);
    return load.apply(this, args);
  });
  const look = RVEmbedViewer.prototype.setStudioLook;
  vi.spyOn(RVEmbedViewer.prototype, 'setStudioLook').mockImplementation(function (this: RVEmbedViewer, ...args) {
    trackViewer(this);
    return look.apply(this, args);
  });
  vi.spyOn(PMREMGenerator.prototype, 'fromScene').mockImplementation(smallFromScene);
}

/** Register direct viewers immediately, including tests which never load a model. */
export function createStudioViewer(options: RVEmbedOptions = {}): RVEmbedViewer {
  const viewer = new RVEmbedViewer({ width: 96, height: 64, dprCap: 1, ...options });
  trackViewer(viewer);
  return viewer;
}

/** Fixed CSS bounds prevent a connected element from expanding to the runner viewport. */
export function createStudioElement(): RVEmbedElement {
  const element = document.createElement('rv-embed') as RVEmbedElement;
  element.style.width = '96px';
  element.style.height = '64px';
  fixtureResources.add(() => element.remove());
  return element;
}

/** Browser globals must be restored by afterEach even if a pending await times out. */
export function installStudioBrowserMocks(reducedMotion = false) {
  const mocks = installEmbedBrowserMocks(reducedMotion);
  fixtureResources.add(() => mocks.restore());
  return mocks;
}

/**
 * Three's renderer uploads its shared 16x16 DFG_LUT on the first PBR frame.
 * It is not a look-owned texture and renderer.dispose() does not dispose that
 * singleton or reset info.memory after forceContextLoss. In an isolated test
 * page we can explicitly free it BEFORE renderer properties are discarded, so
 * a terminal zero-counter assertion still detects every embed-owned leak.
 */
export function sharedStudioPbrTexture(viewer: RVEmbedViewer): DataTexture {
  let texture: unknown;
  viewer.loadResult!.root.traverse(node => {
    if (!(node instanceof Mesh)) return;
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      const properties = viewer.renderer.properties.get(material) as { uniforms?: { dfgLUT?: { value: unknown } } };
      texture ??= properties.uniforms?.dfgLUT?.value;
    }
  });
  if (!(texture instanceof DataTexture) || texture.name !== 'DFG_LUT'
    || texture.image.width !== 16 || texture.image.height !== 16) {
    throw new Error('Expected the renderer-owned DFG_LUT, never an embed-owned texture');
  }
  return texture;
}

/** Release test-owned results even when an assertion fails before delivery. */
export function disposeStudioFixtureResources(): void {
  const cleanups = [...fixtureResources].reverse();
  fixtureResources.clear();
  const errors: unknown[] = [];
  for (const dispose of cleanups) {
    try { dispose(); } catch (error) { errors.push(error); }
  }
  fixtureRenderers.clear();
  if (errors.length) throw new AggregateError(errors, 'Studio fixture cleanup failed');
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** A minimal PMREM-sized, uncompressed RGBE image generated in memory. */
export function tinyHdr(): ArrayBuffer {
  const header = new TextEncoder().encode('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 32 +X 64\n');
  const bytes = new Uint8Array(header.length + 64 * 32 * 4);
  bytes.set(header);
  for (let offset = header.length; offset < bytes.length; offset += 4) {
    bytes.set([128, 128, 128, 129], offset);
  }
  return bytes.buffer;
}

/** Track ownership of both the PMREM target and its attachment texture. */
export function trackStudioTargets() {
  const targets = new Set<WebGLRenderTarget>();
  const textures = new Set<Texture>();
  const disposed: WebGLRenderTarget[] = [];
  const track = (target: WebGLRenderTarget): WebGLRenderTarget => {
    targets.add(target);
    textures.add(target.texture);
    target.addEventListener('dispose', () => {
      targets.delete(target);
      textures.delete(target.texture);
      disposed.push(target);
    });
    return target;
  };
  fixtureResources.add(() => { for (const target of [...targets]) target.dispose(); });
  vi.spyOn(PMREMGenerator.prototype, 'fromScene').mockImplementation(function (this: PMREMGenerator, ...args) {
    return track(smallFromScene.apply(this, args));
  });
  vi.spyOn(PMREMGenerator.prototype, 'fromEquirectangular').mockImplementation(function (this: PMREMGenerator, ...args) {
    return track(fromHdr.apply(this, args));
  });
  return { targets, textures, disposed };
}

/** Real GPU target, but delivery can be delayed past an abort by the test. */
export function environmentResult(viewer: RVEmbedViewer) {
  const generator = new PMREMGenerator(viewer.renderer);
  const room = new RoomEnvironment();
  let target: WebGLRenderTarget;
  try { target = generator.fromScene(room); }
  finally { room.dispose(); generator.dispose(); }
  const disposed = deferred<void>();
  let released = false;
  const dispose = vi.fn(() => {
    if (released) return;
    released = true;
    target.dispose();
    disposed.resolve();
  });
  fixtureResources.add(() => { if (!released) dispose(); });
  const handle: RVEmbedEnvironment = { texture: target.texture, dispose };
  return { handle, dispose, disposed: disposed.promise };
}

export function recordEnvironments(viewer: RVEmbedViewer, onApply?: (texture: Texture | null) => void): Array<Texture | null> {
  const applied: Array<Texture | null> = [];
  let current = viewer.scene.environment;
  Object.defineProperty(viewer.scene, 'environment', {
    configurable: true,
    get: () => current,
    set: (texture: Texture | null) => { current = texture; applied.push(texture); onApply?.(texture); },
  });
  return applied;
}

/** Track the two 256² contact-shadow targets, including the blur scratch target. */
export function trackShadowTargets(viewer: RVEmbedViewer) {
  type Target = NonNullable<Parameters<WebGLRenderer['setRenderTarget']>[0]>;
  const targets = new Set<Target>();
  const live = new Set<Target>();
  const disposed: Target[] = [];
  fixtureResources.add(() => { for (const target of [...live]) target.dispose(); });
  const original = viewer.renderer.setRenderTarget;
  vi.spyOn(viewer.renderer, 'setRenderTarget').mockImplementation(function (...args) {
    const target = args[0];
    if (target && target.width === 256 && target.height === 256 && !targets.has(target)) {
      targets.add(target);
      live.add(target);
      target.addEventListener('dispose', () => { live.delete(target); disposed.push(target); });
    }
    original.apply(viewer.renderer, args);
  });
  return { targets, live, disposed };
}
