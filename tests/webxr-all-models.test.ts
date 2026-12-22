// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * WebXR on every document (fix/webxr-all-models). WebXRPlugin used to come only with the
 * DemoRealvirtualWeb model pack (and one private project), so a plain project document
 * never got the VR / AR entry. Now `main.ts` runs `probeWebXR` once; the `webxr` feature
 * loads only where the browser can present, and no model pack registers the plugin.
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { Box3, Group, PerspectiveCamera, Vector3 } from 'three';
import { mockNavigatorXR, clearNavigatorXR } from './mocks/webxr-mock';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { probeWebXR, WEBXR_FEATURE, type WebXRProbeEnv } from '../src/features/webxr.probe';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';

type Listener = (payload: { kind: string; id: string }) => void;

/** A project document without any model plugin set: core plugin host + real FeatureLoader. */
function makeViewer(opts: { webgpu?: boolean } = {}) {
  const plugins: RVViewerPlugin[] = [];
  // 9f410e16d (plan-2667 P2): FeatureLoader also subscribes to scene lifecycle events.
  const listeners = new Map<string, Set<Listener>>();
  const loadResult = { boundingBox: new Box3(new Vector3(-1, 0, -1), new Vector3(1, 2, 1)) } as LoadResult;
  const viewer = {
    isWebGPU: opts.webgpu === true,
    lastLoadResult: loadResult,
    whenSceneReady: () => Promise.resolve(),
    scene: { add: vi.fn(), remove: vi.fn(), background: null },
    camera: new PerspectiveCamera(),
    renderer: {
      xr: {
        enabled: true, isPresenting: false, setSession: vi.fn(),
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
        getController: vi.fn(() => new Group()),
        getControllerGrip: vi.fn(() => new Group()),
        getSession: vi.fn(() => null),
      },
      domElement: document.createElement('canvas'),
    },
    setSimulationPaused: vi.fn(),
    getPlugin: (id: string) => plugins.find((p) => p.id === id),
    // Like the plugin host: a late plugin gets the loaded model retroactively.
    use(plugin: RVViewerPlugin) {
      if (plugins.some((p) => p.id === plugin.id)) return viewer;
      plugins.push(plugin);
      plugin.onModelLoaded?.(loadResult, viewer as unknown as RVViewer);
      return viewer;
    },
    removePlugin(id: string) {
      const i = plugins.findIndex((p) => p.id === id);
      if (i < 0) return false;
      plugins[i].dispose?.();
      plugins.splice(i, 1);
      for (const l of listeners.get('plugins-changed') ?? []) l({ kind: 'removed', id });
      return true;
    },
    on(event: string, cb: Listener) {
      const callbacks = listeners.get(event) ?? new Set<Listener>();
      listeners.set(event, callbacks);
      callbacks.add(cb);
      return () => callbacks.delete(cb);
    },
    features: undefined as unknown as FeatureLoader,
  };
  viewer.features = new FeatureLoader(viewer as unknown as RVViewer);
  return viewer;
}

const env = (): WebXRProbeEnv => ({ secure: true, xr: navigator.xr ?? undefined });
const settle = () => new Promise((r) => setTimeout(r, 50));
const HEADSET_UA = 'Mozilla/5.0 (Linux; Android 12; Quest 3) AppleWebKit/537.36';

describe('WebXR on every document', () => {
  const origUA = navigator.userAgent;
  afterEach(() => {
    clearNavigatorXR();
    Object.defineProperty(navigator, 'userAgent', { value: origUA, configurable: true });
    document.querySelectorAll('body > *[style*="fixed"]').forEach((b) => b.remove());
  });

  test('XR-capable headset browser: webxr plugin registered, VR button visible', async () => {
    mockNavigatorXR({ vr: true, ar: false });
    Object.defineProperty(navigator, 'userAgent', { value: HEADSET_UA, configurable: true });
    const viewer = makeViewer();

    await expect(probeWebXR(viewer as unknown as RVViewer, env())).resolves.toBe(true);
    expect(viewer.features.isActive(WEBXR_FEATURE)).toBe(true);
    const plugin = viewer.getPlugin('webxr') as unknown as { vrSupported: boolean };
    expect(plugin).toBeDefined();
    expect(plugin.vrSupported).toBe(true);
    await settle();
    expect(document.querySelectorAll('body > *[style*="fixed"]').length).toBeGreaterThanOrEqual(1);
  });

  test('AR phone: the plugin arrives with arSupported already known (ActivityBar AR entry)', async () => {
    mockNavigatorXR({ vr: false, ar: true });
    const viewer = makeViewer();
    await probeWebXR(viewer as unknown as RVViewer, env());
    const plugin = viewer.getPlugin('webxr') as unknown as { arSupported: boolean };
    expect(plugin?.arSupported).toBe(true);
  });

  test('without XR nothing is declared or loaded', async () => {
    clearNavigatorXR();
    const viewer = makeViewer();
    const define = vi.spyOn(viewer.features, 'define');
    await expect(probeWebXR(viewer as unknown as RVViewer, { secure: true, xr: undefined })).resolves.toBe(false);
    expect(define).not.toHaveBeenCalled();
    expect(viewer.features.isDeclared(WEBXR_FEATURE)).toBe(false);
    expect(viewer.getPlugin('webxr')).toBeUndefined();
  });

  test('no immersive mode, insecure context or WebGPU: nothing loaded', async () => {
    mockNavigatorXR({ vr: false, ar: false });
    const plain = makeViewer();
    await expect(probeWebXR(plain as unknown as RVViewer, env())).resolves.toBe(false);
    expect(plain.features.isDeclared(WEBXR_FEATURE)).toBe(false);

    mockNavigatorXR({ vr: true, ar: true });
    const insecure = makeViewer();
    await expect(probeWebXR(insecure as unknown as RVViewer, { secure: false, xr: navigator.xr })).resolves.toBe(false);
    const gpu = makeViewer({ webgpu: true });
    await expect(probeWebXR(gpu as unknown as RVViewer, env())).resolves.toBe(false);
    expect(insecure.getPlugin('webxr')).toBeUndefined();
    expect(gpu.getPlugin('webxr')).toBeUndefined();
  });

  test('a model pack that removes webxr on unregister does not take XR from the next document', async () => {
    mockNavigatorXR({ vr: true, ar: false });
    const viewer = makeViewer();
    await probeWebXR(viewer as unknown as RVViewer, env());
    const first = viewer.getPlugin('webxr');
    expect(viewer.removePlugin('webxr')).toBe(true);
    await settle();
    const again = viewer.getPlugin('webxr');
    expect(again).toBeDefined();
    expect(again).not.toBe(first);
    // A second probe (e.g. another call site) does not register a second instance.
    await probeWebXR(viewer as unknown as RVViewer, env());
    expect(viewer.getPlugin('webxr')).toBe(again);
  });
});
