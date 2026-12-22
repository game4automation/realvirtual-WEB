// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import type { RVViewer } from '../src/core/rv-viewer';
import type { TransparencyHost } from '../src/core/engine/rv-transparency-manager';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineTransparencyFeature } from '../src/features/transparency.register';
import { lazyCoreComponentFeatures } from '../src/core/engine/rv-lazy-core-components';
import { disposeComponentsInSubtree } from '../src/core/engine/rv-scene-loader';
import { CoreSubsystems, type CoreSubsystemsHost } from '../src/core/engine/rv-core-subsystems';
import { materialLayers } from '../src/core/engine/rv-material-layer-hooks';
import { slotCommand } from '../src/core/engine/rv-slot-io';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { createTestViewer } from './helpers/create-test-viewer';
import { plainBytes } from './helpers/nested-placement-fixture';
import { activatePlacementTransparency, transparencyPlacementBytes, watchTransparencyPlacement } from './helpers/transparency-placement-fixture';

async function modelBytes(transparent: boolean): Promise<ArrayBuffer> {
  const root = new Group(); root.name = 'Root';
  const housing = new Group(); housing.name = 'Housing';
  if (transparent) housing.userData.realvirtual = { Transparency: {} };
  const panel = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ opacity: 0.8 }));
  panel.name = 'Panel'; housing.add(panel); root.add(housing);
  const floor = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
  floor.position.y = -2; root.add(floor);
  try { return await new GLTFExporter().parseAsync(root, { binary: true }) as ArrayBuffer; }
  finally {
    root.traverse(node => {
      const mesh = node as Mesh;
      if (mesh.isMesh) { mesh.geometry.dispose(); (mesh.material as MeshStandardMaterial).dispose(); }
    });
  }
}

describe('Transparency on-demand runtime', () => {
  it.each(['clear', 'model change', 'document change', 'failed load'] as const)(
    'releases placement layers before bulk disposal on %s', async (path) => {
      const h = await createTestViewer('webgl', { desRunner: false });
      let off = () => {};
      try {
        const loaded = await h.viewer.loadModel('transparency-layout.glb', {
          data: await transparencyPlacementBytes(), trust: { trusted: true },
        });
        await h.viewer.whenSceneReady();
        const placement = loaded.root.getObjectByName('Placement')!;
        const instance = h.viewer.placements.instanceOf(placement)!;
        expect(instance).toBeTruthy();
        const component = activatePlacementTransparency(loaded.root, h.viewer.initContext()!);
        const manager = h.viewer.transparency.manager!;
        const watched = watchTransparencyPlacement(h.viewer.bakeRegistry, instance, component);
        off = watched.off;
        if (path === 'clear') h.viewer.clearModel();
        else if (path === 'model change') {
          await h.viewer.loadModel('next-model.glb', { data: await plainBytes(), trust: { trusted: true } });
        } else if (path === 'document change') {
          await h.viewer.loadScene({
            id: 'transparency-next-document', name: 'Next document', schemaVersion: 3,
            createdAt: '2026-11-18T00:00:00Z', modifiedAt: '2026-11-18T00:00:00Z',
            base: { kind: 'builtin', url: 'next-document.glb', label: 'Next document' },
            edits: { ops: [], settings: { catalogUrls: [], gridSizeMm: 100 } },
          }, { trusted: true }, { data: await plainBytes() });
        } else {
          await expect(h.viewer.loadModel('broken.glb', {
            data: new Uint8Array([0, 1, 2, 3]).buffer, trust: { trusted: true },
          })).rejects.toThrow();
        }
        watched.expectReleased();
        expect(manager.size).toBe(0);
        manager.update(); manager.clear(); component.dispose(); h.viewer.clearModel();
        watched.expectReleased();
      } finally { off(); h.dispose(); }
    },
  );

  it('drops targets without late writes or double disposal when a host bypasses removal notification', async () => {
    const h = await createTestViewer('webgl', { desRunner: false });
    let watched: ReturnType<typeof watchTransparencyPlacement> | undefined;
    try {
      const loaded = await h.viewer.loadModel('missed-removal.glb', {
        data: await transparencyPlacementBytes(), trust: { trusted: true },
      });
      await h.viewer.whenSceneReady();
      const placement = loaded.root.getObjectByName('Placement')!;
      const instance = h.viewer.placements.instanceOf(placement)!;
      const component = activatePlacementTransparency(loaded.root, h.viewer.initContext()!);
      watched = watchTransparencyPlacement(h.viewer.bakeRegistry, instance, component);
      expect(h.viewer.placements.release(placement)).toBe(true);
      h.viewer.transparency.manager!.update();
      const retained = component as unknown as { targets: unknown[]; meshes: WeakMap<Mesh, unknown> };
      expect(retained.targets).toHaveLength(0);
      for (const p of watched.probes) expect(retained.meshes.has(p.mesh)).toBe(false);
      component.dispose(); h.viewer.clearModel();
      for (const p of watched.probes) {
        expect(p.disposeOptical).toHaveBeenCalledTimes(1);
        expect(p.disposeBase).not.toHaveBeenCalled();
        expect(p.write).not.toHaveBeenCalled();
      }
    } finally {
      watched?.off(); h.dispose();
      // The missed notification left the displaced bases outside normal teardown.
      for (const p of watched?.probes ?? []) p.base.dispose();
    }
  });

  it('leaves unrelated models without a manager and activates into already captured contexts', async () => {
    const transparency: TransparencyHost = { requestRender: vi.fn() };
    const features = new FeatureLoader({ transparency } as RVViewer);
    defineTransparencyFeature(features);
    const captured = { transparency, features };
    // The pipeline was wired while the slot was empty, just as both viewers are.
    const render = vi.fn();
    const core = new CoreSubsystems({
      transportManager: null, tankFillManager: null, pipeFlowManager: null, lampManager: null,
      energyChainManager: null, gizmoManager: { tick: () => false },
      get transparencyManager() { return transparency.manager; },
      markRenderDirty: render, markShadowsDirty() {},
    } as unknown as CoreSubsystemsHost);

    const plain = await loadBakedGLB('plain.glb', new Scene(), { ...captured, data: await modelBytes(false) });
    expect(transparency.manager).toBeUndefined();
    expect(features.isActive('transparency')).toBe(false);
    disposeComponentsInSubtree(plain.registry, plain.root);
    plain.bakedAsset!.dispose();

    const loaded = await loadBakedGLB('transparency.glb', new Scene(), { ...captured, data: await modelBytes(true) });
    try {
      expect(features.isActive('transparency')).toBe(true);
      const manager = transparency.manager!;
      expect(manager).toBeDefined();
      const instance = loaded.registry.getAll<object>('Transparency')[0].instance;
      const panel = loaded.root.getObjectByName('Panel') as Mesh;
      const original = panel.material;
      slotCommand(instance, 'SignalTransparent', true);
      expect(manager.size).toBe(1);
      expect((panel.material as MeshStandardMaterial).opacity).toBeCloseTo(0.28);

      core.visuals(0);
      const foreign = new MeshStandardMaterial({ opacity: 0.5 });
      panel.material = foreign; core.visuals(0);
      expect((panel.material as MeshStandardMaterial).opacity).toBeCloseTo(0.175);
      expect(render).toHaveBeenCalled();
      expect(materialLayers.base(panel.material as MeshStandardMaterial)).toBe(foreign);
      slotCommand(instance, 'SignalTransparent', false);
      expect(panel.material).toBe(foreign);
      foreign.dispose(); panel.material = original;
      expect(captured.transparency.manager).toBe(manager);
    } finally {
      transparency.manager?.clear();
      disposeComponentsInSubtree(loaded.registry, loaded.root);
      loaded.bakedAsset!.dispose();
    }
  });

  it('creates an independent manager for each embed host even when the component module is cached', async () => {
    const data = await modelBytes(true);
    const hosts: TransparencyHost[] = [{ requestRender: vi.fn() }, { requestRender: vi.fn() }];
    for (const transparency of hosts) {
      expect(transparency.manager).toBeUndefined();
      const loaded = await loadBakedGLB('embed-transparency.glb', new Scene(), {
        data: data.slice(0), transparency, features: lazyCoreComponentFeatures,
      });
      try {
        expect(transparency.manager).toBeDefined();
        const instance = loaded.registry.getAll<object>('Transparency')[0].instance;
        slotCommand(instance, 'SignalTransparent', true);
        expect(transparency.manager!.size).toBe(1);
        transparency.manager!.clear();
        expect(transparency.manager!.size).toBe(0);
        expect((loaded.root.getObjectByName('Panel') as Mesh).material).toMatchObject({ opacity: 0.8, transparent: false });
      } finally {
        disposeComponentsInSubtree(loaded.registry, loaded.root);
        loaded.bakedAsset!.dispose();
      }
    }
    expect(hosts[0].manager).not.toBe(hosts[1].manager);
  });
});
