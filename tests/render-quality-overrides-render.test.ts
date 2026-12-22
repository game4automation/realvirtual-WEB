// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, type Material } from 'three';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { EnvironmentScenePlugin } from '../src/features/environment-scene.body';
import { loadVisualSettings, saveVisualSettings } from '../src/core/hmi/visual-settings-store';
import { setRenderingMode } from '../src/core/sim-rendering-settings-store';
import { VRQualityOverride } from '../src/plugins/webxr-quality';
import type { VisualPreset } from '../src/core/hmi/visual-presets';
import fast from '../public/presets/Fast.preset.json';
import { afterReadback, chooseN8AO, qualityViewer } from './helpers/render-quality';

describe('effective WebGL quality', () => {
  const view = qualityViewer();

  it('updates opacity, pass and mirror once and leaves settings untouched', () => {
    const { v, owner, post } = view();
    const ground = v.groundMesh!.material as Material;
    const mirror = v['_groundReflector']!;
    const strength = vi.spyOn(mirror, 'setStrength');
    const before = ground.version;
    expect(ground.opacity).toBeCloseTo(0.7);
    owner.set({ reflection: false, ao: false });
    expect(ground.opacity).toBe(1);
    expect(mirror.mesh.visible).toBe(false);
    expect(post.gtaoPass!.enabled).toBe(false);
    expect(v.reflectionEnabled).toBe(true);
    expect(v.aoMode).toBe('gtao');
    owner.set({ reflection: false, ao: false });
    v.ssaoEnabled = false;
    v.ssaoEnabled = true;
    v.reflectionStrength = 0.75;
    expect(post.gtaoPass!.enabled).toBe(false);
    expect(ground.version).toBe(before);
    expect(strength).not.toHaveBeenCalled();
    owner.release();
    expect(ground.opacity).toBeCloseTo(0.55);
    expect(strength).toHaveBeenCalledOnce();
    expect(mirror.mesh.visible).toBe(true);
    expect(post.gtaoPass!.enabled).toBe(true);
  });

  it('builds a late environment mirror after release and hands back to the standard floor', async () => {
    const { v, owner } = view();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, json: async () => ({ id: 'test-hall', label: 'Test hall', schemaVersion: 1, glb: 'hall.glb', floorY: 0 }),
    })));
    vi.spyOn(gltfLoader, 'loadAsync').mockImplementation(async () => {
      const scene = new Group();
      scene.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial()));
      return { scene } as never;
    });
    vi.spyOn(v.sceneVisuals, 'setEnvironmentHdrOverride').mockResolvedValue(undefined);
    const plugin = new EnvironmentScenePlugin();
    v.use(plugin);
    owner.set({ reflection: false });
    saveVisualSettings({ ...loadVisualSettings(), environment: 'test-hall' });
    await vi.waitFor(() => expect(plugin.activeEnvironment).toBe('test-hall'));
    expect(plugin['_mirror']).toBeNull();
    owner.release();
    const mirror = plugin['_mirror']!.mesh;
    expect(mirror.visible).toBe(true);
    expect(owner.state.current().mirror).toBe('environment');
    owner.set({ reflection: false });
    expect(mirror.visible).toBe(false);
    saveVisualSettings({ ...loadVisualSettings(), environment: 'none' });
    expect(plugin['_mirror']).toBeNull();
    expect(v['_groundReflector']!.mesh.visible).toBe(false);
    owner.release();
    expect(owner.state.current().mirror).toBe('ground');
    expect(v['_groundReflector']!.mesh.visible).toBe(true);
  });

  it('finishes N8AO under a reduction without enabling it or saving the reduction', async () => {
    const { v, owner, post } = view();
    owner.set({ ao: false });
    chooseN8AO(v);
    await vi.waitFor(() => expect(post.n8aoPass?.enabled).toBe(false), { timeout: 10_000 });
    await afterReadback();
    expect(loadVisualSettings().aoMode).toBe('n8ao');
    expect(post.gtaoPass!.enabled).toBe(false);
    owner.release();
    expect(post.n8aoPass!.enabled).toBe(true);
  }, 20_000);

  it('saves only the current failed N8AO request and keeps the fallback suppressed', async () => {
    const { v, owner, post } = view();
    vi.spyOn(post as unknown as { loadN8AO(id: number): Promise<void> }, 'loadN8AO').mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    owner.set({ ao: false });
    chooseN8AO(v);
    await afterReadback();
    expect(v.aoMode).toBe('gtao');
    expect(loadVisualSettings().aoMode).toBe('gtao');
    expect(post.gtaoPass!.enabled).toBe(false);
    owner.release();
    expect(post.gtaoPass!.enabled).toBe(true);
  });

  it('ignores a stale N8AO rejection and its timer when another writer selected off', async () => {
    const { v, post } = view();
    let fail!: () => void;
    vi.spyOn(post as unknown as { loadN8AO(id: number): Promise<void> }, 'loadN8AO')
      .mockImplementation(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('late')); }));
    chooseN8AO(v);
    v.aoMode = 'off';
    fail();
    await afterReadback();
    expect(v.aoMode).toBe('off');
    expect(loadVisualSettings().aoMode).toBe('n8ao');
    expect(post.gtaoPass!.enabled).toBe(false);
  });

  it('coalesces settings and mode writes and retains reductions across the VR preset', () => {
    const { v, owner, post } = view();
    const changed = vi.fn();
    owner.onEffectiveChange(changed);
    owner.set({ ao: false, reflection: false });
    const normal = loadVisualSettings();
    v.applyVisualSettings({ ...normal, aoMode: 'off', reflectionEnabled: false });
    expect(changed).toHaveBeenCalledOnce();
    changed.mockClear();
    v.renderMode = 'default';
    expect(changed).toHaveBeenCalledOnce();
    const vr = new VRQualityOverride(() => [fast as unknown as VisualPreset]);
    expect(vr.enter(v)).toBe(true);
    expect(post.gtaoPass!.enabled).toBe(false);
    vr.exit(v);
    expect(post.gtaoPass!.enabled).toBe(false);
    expect(v.aoMode).toBe('gtao');
    owner.release();
    expect(post.gtaoPass!.enabled).toBe(true);
  });

  it('applies the longest interval on the next dispatch and respects the explicit bypass', () => {
    const { v, owner } = view();
    const loop = v.loop;
    loop.shouldThrottle = () => true;
    const render = loop.onRender = vi.fn();
    const tick = (t: number) => loop['dispatchRender'](t, 0.01);
    v.fpsCap = 30;
    owner.set({ frameIntervalS: 1 / 15 });
    expect(loop.effectiveFrameInterval).toBe(1 / 15);
    tick(1);
    tick(1.01);
    expect(render).toHaveBeenCalledOnce();
    owner.release();
    expect(loop.effectiveFrameInterval).toBe(1 / 30);
    tick(1.02);
    expect(render).toHaveBeenCalledTimes(2);
    setRenderingMode('reduced');
    tick(1.03);
    tick(1.04);
    expect(render).toHaveBeenCalledTimes(3);
    loop.renderCapSuppressed = true;
    tick(1.05);
    expect(render).toHaveBeenCalledTimes(4);
  });
});

describe('WebGPU renderer with the WebGL backend', () => {
  const view = qualityViewer('webgpu-gl');
  it('updates the TSL AO graph only across effective on/off boundaries', () => {
    const { v, owner } = view();
    const pipeline = v._ensureTslPost()!;
    const toggle = vi.spyOn(pipeline, 'setAoEnabled');
    owner.set({ ao: false });
    owner.set({ ao: false });
    v.aoMode = 'n8ao';
    expect(pipeline.aoEnabled).toBe(false);
    owner.release();
    expect(pipeline.aoEnabled).toBe(true);
    expect(toggle.mock.calls).toEqual([[false], [true]]);
  });
});
