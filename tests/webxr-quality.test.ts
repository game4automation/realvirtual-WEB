// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * fix/webxr-quest-perf: an immersive VR session (Meta Quest 3) renders with a
 * reduced XR framebuffer (default 0.8, `?xrScale=` overrides), maximum fixed
 * foveation, and the "Fast" visual preset applied for the session only. Leaving
 * VR restores the previous look; the user's stored visual settings are never
 * written.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Box3, Group, PerspectiveCamera, Scene, Vector3 } from 'three';
import fastPresetJson from '../public/presets/Fast.preset.json';
import defaultPresetJson from '../public/presets/Default.preset.json';
import {
  VR_FRAMEBUFFER_SCALE_DEFAULT, VR_FRAMEBUFFER_SCALE_MIN, VR_FRAMEBUFFER_SCALE_MAX, VR_FOVEATION,
  resolveVRFramebufferScale, configureVRFramebuffer, VRQualityOverride,
} from '../src/plugins/webxr-quality';
import { loadPublishedPresets, type VisualPreset } from '../src/core/hmi/visual-presets';
import {
  loadVisualSettings, saveVisualSettings, getDefaultVisualSettings, type VisualSettings,
} from '../src/core/hmi/visual-settings-store';
import { WebXRPlugin } from '../src/plugins/webxr-plugin';
import { mockNavigatorXR, clearNavigatorXR } from './mocks/webxr-mock';

const FAST = fastPresetJson as unknown as VisualPreset;
const DEFAULT = defaultPresetJson as unknown as VisualPreset;

function storeDefaultLook(): VisualSettings {
  const s = { ...getDefaultVisualSettings(), renderMode: DEFAULT.settings.renderMode, shadowMapSize: 2048 };
  saveVisualSettings(s);
  return loadVisualSettings();
}

describe('resolveVRFramebufferScale', () => {
  it('defaults to 0.8 without a parameter', () => {
    expect(VR_FRAMEBUFFER_SCALE_DEFAULT).toBe(0.8);
    expect(resolveVRFramebufferScale('')).toBe(0.8);
    expect(resolveVRFramebufferScale('?model=x.glb')).toBe(0.8);
  });

  it('takes ?xrScale= and clamps it', () => {
    expect(resolveVRFramebufferScale('?xrScale=1.0')).toBe(1);
    expect(resolveVRFramebufferScale('?a=1&xrScale=0.6')).toBe(0.6);
    expect(resolveVRFramebufferScale('?xrScale=10')).toBe(VR_FRAMEBUFFER_SCALE_MAX);
    expect(resolveVRFramebufferScale('?xrScale=0.05')).toBe(VR_FRAMEBUFFER_SCALE_MIN);
  });

  it('ignores invalid values', () => {
    for (const bad of ['?xrScale=', '?xrScale=abc', '?xrScale=0', '?xrScale=-1', '?xrScale=NaN']) {
      expect(resolveVRFramebufferScale(bad)).toBe(0.8);
    }
  });
});

describe('configureVRFramebuffer', () => {
  it('sets scale and foveation before a session', () => {
    const xr = { isPresenting: false, setFramebufferScaleFactor: vi.fn(), setFoveation: vi.fn() };
    expect(configureVRFramebuffer(xr, '?xrScale=0.7')).toBe(0.7);
    expect(xr.setFramebufferScaleFactor).toHaveBeenCalledWith(0.7);
    expect(xr.setFoveation).toHaveBeenCalledWith(VR_FOVEATION);
    expect(VR_FOVEATION).toBe(1);
  });

  it('leaves a presenting session alone (three cannot change it then)', () => {
    const xr = { isPresenting: true, setFramebufferScaleFactor: vi.fn(), setFoveation: vi.fn() };
    expect(configureVRFramebuffer(xr, '')).toBeNull();
    expect(xr.setFramebufferScaleFactor).not.toHaveBeenCalled();
    expect(xr.setFoveation).not.toHaveBeenCalled();
  });

  it('never throws on an XR manager without or with a failing setter', () => {
    expect(configureVRFramebuffer({ isPresenting: false }, '')).toBeNull();
    const throwing = { isPresenting: false, setFramebufferScaleFactor: () => { throw new Error('x'); } };
    expect(configureVRFramebuffer(throwing, '')).toBeNull();
  });
});

describe('VRQualityOverride', () => {
  beforeEach(() => localStorage.removeItem('rv-visual-settings'));

  it('enter applies Fast without saving, exit restores the previous look', () => {
    const before = storeDefaultLook();
    const applied: VisualSettings[] = [];
    const target = { applyVisualSettings: (s: VisualSettings) => { applied.push(structuredClone(s)); } };
    const ovr = new VRQualityOverride(() => [DEFAULT, FAST]);

    expect(ovr.enter(target)).toBe(true);
    expect(ovr.active).toBe(true);
    expect(applied).toHaveLength(1);
    expect(applied[0].renderMode).toBe(FAST.settings.renderMode);
    // Constructor-only / DPR fields stay as stored: they do not help in XR.
    expect(applied[0].antialias).toBe(before.antialias);
    expect(applied[0].maxDpr).toBe(before.maxDpr);
    // The user's stored settings are untouched.
    expect(loadVisualSettings()).toEqual(before);

    // A second enter (repeated sessionstart) does not stack.
    expect(ovr.enter(target)).toBe(true);
    expect(applied).toHaveLength(1);

    ovr.exit(target);
    expect(ovr.active).toBe(false);
    expect(applied).toHaveLength(2);
    expect(applied[1]).toEqual(before);
    expect(applied[1].renderMode).toBe(DEFAULT.settings.renderMode);
    expect(loadVisualSettings()).toEqual(before);
  });

  it('exit without enter does nothing', () => {
    const target = { applyVisualSettings: vi.fn() };
    new VRQualityOverride(() => [FAST]).exit(target);
    expect(target.applyVisualSettings).not.toHaveBeenCalled();
  });

  it('without a Fast preset nothing is applied and exit stays a no-op', () => {
    const target = { applyVisualSettings: vi.fn() };
    const ovr = new VRQualityOverride(() => [DEFAULT]);
    expect(ovr.enter(target)).toBe(false);
    ovr.exit(target);
    expect(target.applyVisualSettings).not.toHaveBeenCalled();
  });

  it('a throwing apply never breaks the session and leaves the override inactive', () => {
    const target = { applyVisualSettings: vi.fn(() => { throw new Error('boom'); }) };
    const ovr = new VRQualityOverride(() => [FAST]);
    expect(ovr.enter(target)).toBe(false);
    expect(ovr.active).toBe(false);
  });
});

describe('WebXRPlugin VR session quality', () => {
  const origUA = navigator.userAgent;

  beforeEach(async () => {
    localStorage.removeItem('rv-visual-settings');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = url.endsWith('index.json') ? ['Default', 'Fast']
        : url.includes('Fast.preset.json') ? FAST
        : url.includes('Default.preset.json') ? DEFAULT : null;
      return { ok: body !== null, json: async () => body } as Response;
    }));
    await loadPublishedPresets();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearNavigatorXR();
    Object.defineProperty(navigator, 'userAgent', { value: origUA, configurable: true });
    localStorage.removeItem('rv-visual-settings');
  });

  function makeViewer() {
    const listeners: Record<string, Array<() => void>> = {};
    const xr = {
      enabled: true,
      isPresenting: false,
      setSession: vi.fn(),
      setFramebufferScaleFactor: vi.fn(),
      setFoveation: vi.fn(),
      setReferenceSpaceType: vi.fn(),
      addEventListener: vi.fn((ev: string, cb: () => void) => { (listeners[ev] ??= []).push(cb); }),
      removeEventListener: vi.fn(),
      getController: vi.fn(() => new Group()),
      getControllerGrip: vi.fn(() => new Group()),
      getCamera: vi.fn(() => new PerspectiveCamera()),
      getSession: vi.fn(() => null),
    };
    const viewer = {
      renderer: { xr, domElement: document.createElement('canvas') },
      isWebGPU: false,
      scene: new Scene(),
      camera: new PerspectiveCamera(),
      highlighter: { clear: vi.fn() },
      raycastManager: { setEnabled: vi.fn() },
      setSimulationPaused: vi.fn(),
      applyVisualSettings: vi.fn(),
    };
    const fire = (ev: string) => { for (const cb of listeners[ev] ?? []) cb(); };
    return { viewer, xr, fire };
  }

  it('configures the XR framebuffer, applies Fast in VR and restores it on exit', async () => {
    mockNavigatorXR({ vr: true, ar: false });
    const before = storeDefaultLook();
    const plugin = new WebXRPlugin();
    const { viewer, xr, fire } = makeViewer();
    plugin.onModelLoaded(
      { boundingBox: new Box3(new Vector3(-1, 0, -1), new Vector3(1, 2, 1)) } as never,
      viewer as never,
    );
    await plugin.whenSupportChecked();
    await new Promise((r) => setTimeout(r, 0));

    // Before any setSession: scale + foveation set (VRButton may start the session itself).
    expect(xr.setFramebufferScaleFactor).toHaveBeenLastCalledWith(VR_FRAMEBUFFER_SCALE_DEFAULT);
    expect(xr.setFoveation).toHaveBeenLastCalledWith(VR_FOVEATION);
    expect(xr.setSession).not.toHaveBeenCalled();

    xr.isPresenting = true;
    fire('sessionstart');
    expect(viewer.applyVisualSettings).toHaveBeenCalledTimes(1);
    expect(viewer.applyVisualSettings.mock.calls[0][0].renderMode).toBe(FAST.settings.renderMode);
    expect(loadVisualSettings()).toEqual(before);

    xr.isPresenting = false;
    xr.setFramebufferScaleFactor.mockClear();
    fire('sessionend');
    expect(viewer.applyVisualSettings).toHaveBeenCalledTimes(2);
    expect(viewer.applyVisualSettings.mock.calls[1][0]).toEqual(before);
    expect(loadVisualSettings()).toEqual(before);
    // An AR session may have changed the scale; the next VR entry gets the VR value again.
    expect(xr.setFramebufferScaleFactor).toHaveBeenLastCalledWith(VR_FRAMEBUFFER_SCALE_DEFAULT);

    plugin.dispose();
  });

  it('deactivating the plugin mid-session restores the previous look', async () => {
    mockNavigatorXR({ vr: true, ar: false });
    const before = storeDefaultLook();
    const plugin = new WebXRPlugin();
    const { viewer, xr, fire } = makeViewer();
    plugin.onModelLoaded(
      { boundingBox: new Box3(new Vector3(-1, 0, -1), new Vector3(1, 2, 1)) } as never,
      viewer as never,
    );
    await plugin.whenSupportChecked();
    await new Promise((r) => setTimeout(r, 0));

    xr.isPresenting = true;
    fire('sessionstart');
    plugin.onDeactivate();
    expect(viewer.applyVisualSettings).toHaveBeenCalledTimes(2);
    expect(viewer.applyVisualSettings.mock.calls[1][0]).toEqual(before);
  });
});
