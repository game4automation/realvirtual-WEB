// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-792 — the environment scene builder on a REAL viewer.
 *
 * What it pins (plugins 4): selecting an environment adds exactly one scene fixture, hides the
 * checker ground and sets the sky override; selecting `none` — and disposing — give all three
 * back and free the GPU resources. And: before an environment is selected, nothing under
 * `environments/` is requested.
 *
 * The GLB load and the manifest fetch are stubbed (a fixture GLB would have to be served by the
 * dev server); the sky override is recorded instead of decoded, so no HDR is needed either.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Texture } from 'three';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { loadVisualSettings, saveVisualSettings } from '../src/core/hmi/visual-settings-store';
import { EnvironmentScenePlugin, ENVIRONMENT_SCENE_ROOT_NAME } from '../src/features/environment-scene.body';
import { setAppConfig } from '../src/core/rv-app-config';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import type { RVViewer } from '../src/core/rv-viewer';

const MANIFEST = { id: 'test-hall', label: 'Test hall', schemaVersion: 1, glb: 'hall.glb', skyHdr: 'sky.hdr', floorY: 0.5 };

interface Built { root: Group; geometry: BoxGeometry; material: MeshBasicMaterial; map: Texture }

function select(id: string): void {
  const s = loadVisualSettings();
  s.environment = id;
  saveVisualSettings(s);
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('environment scene builder', () => {
  let handle: TestViewerHandle;
  let viewer: RVViewer;
  let plugin: EnvironmentScenePlugin;
  let built: Built[];
  let requested: string[];
  let sky: (string | null)[];
  let releaseGlb: (() => void) | null;
  let groundAtStart = false;

  const fixtures = (): Group[] => viewer.scene.children.filter((c) => c.name === ENVIRONMENT_SCENE_ROOT_NAME) as Group[];

  beforeEach(async () => {
    localStorage.clear();
    setAppConfig({});
    built = []; requested = []; sky = []; releaseGlb = null;
    handle = await createTestViewer('webgl', { width: 160, height: 120, ground: true });
    viewer = handle.viewer;

    const realFetch = globalThis.fetch.bind(globalThis);
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (!u.includes('/environments/')) return realFetch(url, init);
      requested.push(u);
      if (u.endsWith('environments/test-hall/environment.json')) return { ok: true, json: async () => MANIFEST } as unknown as Response;
      return { ok: false, json: async () => ({}) } as unknown as Response;
    }));
    vi.spyOn(gltfLoader, 'loadAsync').mockImplementation(async (url: string) => {
      requested.push(String(url));
      if (releaseGlb === null) await new Promise<void>((r) => { releaseGlb = r; });
      const map = new Texture();
      const geometry = new BoxGeometry(1, 1, 1);
      const material = new MeshBasicMaterial({ map });
      const root = new Group();
      root.add(new Mesh(geometry, material));
      built.push({ root, geometry, material, map });
      return { scene: root } as never;
    });
    vi.spyOn(viewer.sceneVisuals, 'setEnvironmentHdrOverride').mockImplementation(async (url: string | null) => { sky.push(url); });
    groundAtStart = viewer.groundVisible;
    plugin = new EnvironmentScenePlugin();
    releaseGlb = () => { /* loads resolve at once unless a test holds them */ };
  }, 120_000);

  afterEach(() => {
    plugin.dispose();
    handle?.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('requests nothing while no environment is selected', async () => {
    plugin.init(viewer);
    await new Promise((r) => setTimeout(r, 30));
    expect(requested).toEqual([]);
    expect(fixtures()).toHaveLength(0);
    expect(plugin.activeEnvironment).toBe('none');
  });

  it('builds one fixture, hides the ground, sets the sky — and gives all of it back on none', async () => {
    plugin.init(viewer);
    const groundBefore = viewer.groundVisible;
    select('test-hall');
    await until(() => plugin.activeEnvironment === 'test-hall', 'the environment to be drawn');

    expect(fixtures()).toHaveLength(1);
    const root = fixtures()[0];
    expect(root.position.y).toBe(-0.5); // floorY 0.5 lands on Y = 0
    expect(built[0].material.toneMapped).toBe(false);
    expect(viewer.groundVisible).toBe(false);
    expect(viewer.sceneVisuals.environmentBounds?.radius).toBeCloseTo(Math.sqrt(3) / 2, 5); // the far plane follows the building
    expect(sky).toHaveLength(1);
    expect(sky[0]).toMatch(/environments\/test-hall\/sky\.hdr$/);

    const disposed = { geometry: vi.spyOn(built[0].geometry, 'dispose'), material: vi.spyOn(built[0].material, 'dispose'), map: vi.spyOn(built[0].map, 'dispose') };
    select('none');
    expect(fixtures()).toHaveLength(0);
    expect(plugin.activeEnvironment).toBe('none');
    expect(viewer.groundVisible).toBe(groundBefore);
    expect(viewer.sceneVisuals.environmentBounds).toBeNull();
    expect(sky).toEqual([sky[0], null]);
    expect(disposed.geometry).toHaveBeenCalledTimes(1);
    expect(disposed.material).toHaveBeenCalledTimes(1);
    expect(disposed.map).toHaveBeenCalledTimes(1);
  });

  it('drops a load that finishes after the selection changed', async () => {
    plugin.init(viewer);
    releaseGlb = null; // hold the GLB load
    select('test-hall');
    await until(() => releaseGlb !== null, 'the GLB load to start');
    select('none');
    const hold = releaseGlb as unknown as () => void;
    hold();
    await until(() => built.length === 1, 'the held load to resolve');
    await new Promise((r) => setTimeout(r, 20));
    expect(fixtures()).toHaveLength(0);
    expect(viewer.groundVisible).toBe(groundAtStart);
    expect(sky).toEqual([]);
  });

  it('an environment without a valid manifest draws nothing and leaves the ground alone', async () => {
    plugin.init(viewer);
    select('missing-hall');
    await until(() => requested.some((u) => u.includes('missing-hall')), 'the manifest request');
    await new Promise((r) => setTimeout(r, 20));
    expect(fixtures()).toHaveLength(0);
    expect(viewer.groundVisible).toBe(groundAtStart);
    expect(built).toHaveLength(0);
  });

  it.each([true, false])('reconciles the actual floor when editor changes to %s during import', async editor => {
    plugin.init(viewer);
    select('test-hall');
    await until(() => fixtures().length === 1, 'environment fixture');
    viewer.reflectionEnabled = true;
    viewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
    viewer.modes.register({ id: 'hmi', label: 'HMI' });
    viewer.modes.setMode(editor ? 'hmi' : 'editor');
    viewer.use(plugin);
    const q = plugin['quality']!;
    const seen: string[] = [];
    q.state.onChange(() => seen.push(q.state.current().mirror));
    expect(!!plugin['_mirror']?.mesh.visible).toBe(editor);
    viewer.modes.setMode(editor ? 'editor' : 'hmi');
    const core = viewer['_visualSettingsController'];
    expect(core.quality).toBeUndefined();
    expect(q.effectiveWithoutMe().reflection).toBe(!editor);
    expect(!!plugin['_mirror']?.mesh.visible).toBe(!editor);
    await core.loading;
    expect(!!plugin['_mirror']?.mesh.visible).toBe(!editor);
    expect(seen).toEqual([editor ? 'none' : 'environment']);
  });

  it('delivers one settled floor snapshot per capture edge', async () => {
    viewer.reflectionEnabled = true;
    viewer.use(plugin);
    select('test-hall');
    await until(() => !!plugin['_mirror'], 'floor mirror');
    await viewer['_visualSettingsController'].loading;
    const q = plugin['quality']!;
    viewer.use({
      id: 'suppress-floor',
      init(_, ctx) { ctx!.renderQuality.set({ reflection: false }, { suspendDuring: ['capture'] }); },
    });
    const seen: [boolean, string, boolean][] = [];
    q.state.onChange(() => {
      const { capture, mirror } = q.state.current();
      seen.push([capture, mirror, plugin['_mirror']!.mesh.visible]);
    });
    viewer.renderFrameForCapture();
    expect(seen).toEqual([[true, 'environment', true], [false, 'none', false]]);
  });

  it('restores the environment mirror in a capture deferred by an effective listener', async () => {
    viewer.reflectionEnabled = true;
    viewer.use(plugin);
    select('test-hall');
    await until(() => !!plugin['_mirror'], 'floor mirror');
    const mirror = plugin['_mirror']!.mesh;
    const passes: boolean[] = [];
    viewer.use({
      id: 'capture-quality',
      init(_, ctx) {
        ctx!.renderQuality.set({ reflection: false }, { suspendDuring: ['capture'] });
      },
    });
    await viewer['_visualSettingsController'].loading;
    expect(mirror.visible).toBe(false);
    vi.spyOn(viewer as unknown as { render(): void }, 'render').mockImplementation(() => {
      passes.push(mirror.visible);
    });
    let restored: boolean | undefined;
    let deliveries = 0;
    const edges: [boolean, string][] = [];
    viewer.use({
      id: 'capture-observer',
      init(_, ctx) {
        ctx!.renderQuality.state.onChange(() => {
          const { capture, mirror } = ctx!.renderQuality.state.current();
          edges.push([capture, mirror]);
        });
        ctx!.renderQuality.onEffectiveChange(() => {
          if (++deliveries > 1) return;
          queueMicrotask(() => {
            viewer.renderFrameForCapture();
            restored = mirror.visible;
          });
        });
      },
    });
    viewer.use({ id: 'capture-trigger', init(_, ctx) { ctx!.renderQuality.set({ ao: false }); } });
    expect(passes).toEqual([]);
    await Promise.resolve();
    expect(passes).toEqual([true]);
    expect(restored).toBe(false);
    expect(deliveries).toBe(3);
    expect(edges).toEqual([[true, 'environment'], [false, 'none']]);
  });

  it('restores the ground and sky and frees resources even if mirror removal throws', async () => {
    viewer.reflectionEnabled = true;
    viewer.use(plugin);
    select('test-hall');
    await until(() => !!plugin['_mirror'], 'floor mirror');
    const freed = vi.spyOn(built[0].geometry, 'dispose');
    vi.spyOn(plugin['quality']!, 'reportMirror').mockImplementation(() => { throw new Error('mirror removal'); });
    expect(() => plugin.dispose()).toThrow('mirror removal');
    expect(freed).toHaveBeenCalledOnce();
    expect(viewer.groundVisible).toBe(groundAtStart);
    expect(sky[sky.length - 1]).toBeNull();
  });

  it('keeps the user mirror visible across capture and a queued suppress/release pair', async () => {
    // Finish the fixture first. The subscription, capture and release run in one turn.
    plugin.init(viewer);
    select('test-hall');
    await until(() => fixtures().length === 1, 'environment fixture');
    viewer.reflectionEnabled = true;
    viewer.use(plugin);
    const mirror = plugin['_mirror']!.mesh;
    const core = viewer['_visualSettingsController'];
    const passes: boolean[] = [], snapshots: string[] = [];
    vi.spyOn(viewer as unknown as { render(): void }, 'render').mockImplementation(() => {
      passes.push(mirror.visible);
    });
    viewer.use({
      id: 'temporary-suppression',
      init(_, ctx) {
        const q = ctx!.renderQuality;
        q.state.onChange(() => snapshots.push(q.state.current().mirror));
        q.set({ reflection: false }, { suspendDuring: ['capture'] });
        viewer.renderFrameForCapture();
        q.release();
      },
    });
    expect(core.quality).toBeUndefined();
    expect(passes).toEqual([true]);
    expect(mirror.visible).toBe(true);
    expect(snapshots).toEqual([]);
    await core.loading;
    expect(core.quality).toBeDefined();
    expect(mirror.visible).toBe(true);
    expect(snapshots).toEqual(['environment']);
  });

  it('releases pending quality registrations and a mirror during real viewer shutdown', async () => {
    // Build before subscribing, so even a fast module fetch cannot beat shutdown.
    plugin.init(viewer);
    select('test-hall');
    await until(() => fixtures().length === 1, 'environment fixture');
    viewer.reflectionEnabled = true;
    viewer.use(plugin);
    expect(plugin['_mirror']).toBeTruthy();
    const core = viewer['_visualSettingsController'];
    const changed = vi.fn(), cleaned = vi.fn();
    viewer.use({
      id: 'shutdown-owner',
      init(_, ctx) {
        const q = ctx!.renderQuality;
        q.set({ ao: false });
        q.state.onChange(changed);
        q.onEffectiveChange(changed);
        q.reportMirror(true);
        this.dispose = () => {
          q.reportMirror(false);
          q.reportMirror(false);
          q.release();
          q.release();
          cleaned();
        };
      },
    });
    const freed = vi.spyOn(built[0].geometry, 'dispose');
    const ground = vi.spyOn(viewer, 'suppressGround');
    expect(core.loading).toBeDefined();
    expect(core.quality).toBeUndefined();
    const pending = core.loading;
    expect(core.pendingQuality.size).toBeGreaterThan(0);
    viewer.dispose();
    expect(core.pendingQuality.size).toBe(0);
    viewer.dispose();
    await pending;
    expect(viewer.isDisposed).toBe(true);
    expect(cleaned).toHaveBeenCalledOnce();
    expect(freed).toHaveBeenCalledOnce();
    expect(ground).toHaveBeenCalledWith('environment-scene', false);
    expect(sky[sky.length - 1]).toBeNull();
    expect(core.entries.size).toBe(0);
    expect(core.pendingQuality.size).toBe(0);
    expect(core.quality).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
  });

  it('dispose releases a drawn environment', async () => {
    plugin.init(viewer);
    select('test-hall');
    await until(() => plugin.activeEnvironment === 'test-hall', 'the environment to be drawn');
    plugin.dispose();
    expect(fixtures()).toHaveLength(0);
    expect(viewer.groundVisible).toBe(groundAtStart);
    expect(sky[sky.length - 1]).toBeNull();
  });
});
