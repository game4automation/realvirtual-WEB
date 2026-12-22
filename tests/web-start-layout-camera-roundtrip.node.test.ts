// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Post-implementation review finding 1: a captured camera (real camera.getPose) applies through the real camera.setPose.
import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { makeTestCameraManager } from './helpers/camera-test-harness';
import type { CameraManager } from '../src/core/rv-camera-manager';
import { CommandRegistry, type CommandContext } from '../src/core/hmi/rv-command-registry';
import { ensureCameraCommandsRegistered } from '../src/core/hmi/camera-commands';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';
import { parseWebStartLayout } from '../src/core/engine/rv-web-start-layout';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';

function setup() {
  const h = makeTestCameraManager();
  const manager = h as unknown as CameraManager;
  const viewer = {
    get camera() { return h.camera; }, controls: h.controls,
    get projection() { return manager.projection; }, get fov() { return manager.fov; },
    getPlugin: () => undefined, setCameraPose: manager.setCameraPose.bind(manager),
  } as unknown as RVViewer;
  const registry = new CommandRegistry();
  ensureCameraCommandsRegistered(registry);
  return { h, manager, viewer, registry };
}

describe('capture then apply with the real camera commands', () => {
  it.each([
    { projection: 'perspective', pose: { position: [1200, 2400, 3600], target: [100, 200, 300], projection: 'perspective', fov: 55 } },
    { projection: 'orthographic', pose: { position: [1000, 2000, 3000], target: [100, 200, 300], projection: 'orthographic', orthoHeight: 2500, fov: 45 } },
  ])('restores a $projection camera without start-layout-skipped', async ({ pose }) => {
    const a = setup();
    a.registry.get('camera.setPose'); // registered
    await a.registry.execute('camera.setPose', pose, { viewer: a.viewer, origin: 'ui' });
    const got = await a.registry.execute('camera.getPose', {}, { viewer: a.viewer, origin: 'ui' });
    expect(got.ok).toBe(true);
    const p = (got as { value: { position: number[]; target: number[]; projection: string; fov: number; orthoHeight?: number } }).value;
    const vec = (v: number[]) => ({ x: v[0], y: v[1], z: v[2] });
    // The capture writes exactly these values (rv-web-start-layout-capture.ts camera part).
    const stored = parseWebStartLayout({ UseCamera: true, CameraPosition: vec(p.position), CameraTarget: vec(p.target),
      CameraProjection: p.projection, CameraFov: p.fov, CameraOrthoHeight: p.orthoHeight ?? 0 }).config;

    const b = setup();
    const root = new Object3D(); root.userData.realvirtual = { WebStartLayout: stored };
    const context = {
      documentOpenId: 1, documentRoot: () => root, modes: { active: 'hmi' }, startLayoutEditorExplicit: false,
      nodes: { getPathForNode: () => 'Cell', getAddressForNode: () => '#cell' },
      resolveReference: () => null, panelOpenerFeatures: () => [], ensureFeature: async () => {},
      executeLayoutCommand: (id: string, args: unknown, signal?: AbortSignal) => b.registry.execute(id, args, { viewer: b.viewer, origin: 'ui', signal } as never),
    } as unknown as PluginContext;
    // workspace.setMode etc. are not registered here: only the camera step is under test.
    const report = await applyWebStartLayout({ viewer: { ...context, modes: { active: 'hmi' } } as PluginContext, openId: 1 });
    expect(report.skipped.filter(s => s.what === 'camera')).toEqual([]);
    expect(report.applied).toContain('camera');
    const after = await b.registry.execute('camera.getPose', {}, { viewer: b.viewer, origin: 'ui' });
    const q = (after as { value: typeof p }).value;
    expect(q.projection).toBe(p.projection);
    expect(q.position.map(Math.round)).toEqual(p.position.map(Math.round));
    if (p.projection === 'orthographic') expect(q.orthoHeight).toBeCloseTo(p.orthoHeight!, 0);
  });
});
