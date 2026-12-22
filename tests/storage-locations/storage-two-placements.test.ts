// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { getComponentInstances } from '../../src/core/engine/rv-component-instances';
import { RVStorageLocations } from '../../src/core/storage-locations/rv-storage-locations';
import { StorageLocationsPlugin } from '../../src/features/storage.body';
import type { PluginContext } from '../../src/core/rv-plugin-context';
import type { RunPreparation, SimRunPreparation } from '../../src/core/sim-run-preparation';
import type { SnapshotJson, SnapshotProvider } from '../../src/core/sdk/rv-snapshot-contract-types';
import { bootRealLoaderViewer, dataUrlOf, documentBytes } from '../helpers/nested-placement-fixture';

/** One file, shared by both occurrences, with deliberately identical node names/ids.
 * Reuses the real-loader two-placement fixture from rv-fmu-placement-load.test.ts.
 * Contracts: node-identity 1/4/5/6/8/13, bake-picking 2/5,
 * component-model 5/7/10, plugins 1/4.
 */
function storageDocument(layout: 'Nodes' | 'Grid'): Group {
  const root = new Group();
  root.name = 'StorageDocument';
  const body = new Mesh(new BoxGeometry(2, 1, 2), new MeshStandardMaterial());
  body.position.y = 0.5;
  root.add(body);
  const rack = new Object3D();
  rack.name = 'Rack';
  rack.position.set(0.2, 0.3, 0.4);
  rack.rotation.y = 0.3;
  rack.userData.realvirtual = { StorageLocations: {
    Layout: layout, Aisles: 1, Columns: 3, Levels: 1, Sides: 'One',
    ColumnPitch: 750, FirstColumnOffset: 250, FirstLevelOffset: 400, SideDepth: 300,
  } };
  // After the extras: setNodeId writes INTO userData.realvirtual and would be overwritten.
  setNodeId(rack, 'rack');
  root.add(rack);
  for (let i = 0; i < 3; i++) {
    const marker = new Object3D();
    marker.name = `Slot${i}`;
    marker.position.set(0.25 + i * 0.75, 0.4, 0.3);
    marker.userData.realvirtual = { StorageLocation: { Group: 0, Enabled: true } };
    setNodeId(marker, `slot-${i}`);
    rack.add(marker);
  }
  return root;
}

describe('StorageLocations: two placements of one document (2475 step 2.5 / test 9.5)', () => {
  it.each(['Nodes', 'Grid'] as const)('%s keeps places, poses, occupancy and snapshot participants independent', async layout => {
    const booted = await bootRealLoaderViewer();
    const viewer = booted.h.viewer;
    const plugin = new StorageLocationsPlugin();
    const releases: (() => void)[] = [];
    try {
      const url = dataUrlOf(await objectToGlb(storageDocument(layout)));
      await viewer.loadModel('storage-layout.glb', { data: await documentBytes([
        { id: 'p1', name: 'Storage1', url, pos: [1, 2, 3] },
        { id: 'p2', name: 'Storage2', url, pos: [5, 4, 9] },
      ]) });
      await viewer.whenSceneReady();
      await viewer.placements.whenMaterialized();
      viewer.scene.updateMatrixWorld(true);
      const registry = viewer.registry!;
      const instances: RVStorageLocations[] = [];
      registry.forEachNode((_path, node) => {
        for (const component of getComponentInstances(node)) {
          if (component instanceof RVStorageLocations) instances.push(component);
        }
      });
      expect(instances).toHaveLength(2);
      const byAddress = new Map(instances.map(s => [registry.getAddressForNode(s.node), s]));
      const keys = [...byAddress.keys()].sort() as string[];
      expect(keys).toEqual(['p1#rack', 'p2#rack']);
      const a = byAddress.get('p1#rack')!;
      const b = byAddress.get('p2#rack')!;
      expect(a).not.toBe(b);
      expect(a.model).not.toBe(b.model);
      expect([a.placeCount, b.placeCount]).toEqual([3, 3]);

      for (let slot = 0; slot < 3; slot++) {
        if (layout === 'Nodes') {
          const first = a.resolvePlaceNode(slot);
          const second = b.resolvePlaceNode(slot);
          expect(first).not.toBeNull();
          expect(second).not.toBeNull();
          expect(first).not.toBe(second);
          expect(registry.getAddressForNode(first!)).toBe(`p1#slot-${slot}`);
          expect(registry.getAddressForNode(second!)).toBe(`p2#slot-${slot}`);
          expect(first!.parent).toBe(a.node);
          expect(second!.parent).toBe(b.node);
        }
        // Common identity-oriented reference: glTF metres -> Unity mm mirrors X.
        const ref = new Object3D();
        const firstPose = a.poseOf(slot, ref);
        const secondPose = b.poseOf(slot, ref);
        expect(firstPose).not.toBeNull();
        expect(secondPose).not.toBeNull();
        expect(secondPose!.x - firstPose!.x).toBeCloseTo(-4000, 6);
        expect(secondPose!.y - firstPose!.y).toBeCloseTo(2000, 6);
        expect(secondPose!.z - firstPose!.z).toBeCloseTo(6000, 6);
      }

      const untouched = JSON.stringify(b.model.state);
      expect(a.model.occupy(0, { id: 17, gen: 1 }, 0, 'first')).toBeNull();
      expect(a.model.stock()).toBe(1);
      expect(JSON.stringify(b.model.state)).toBe(untouched);

      // Drive the production plugin's preparation hook with real scene/registry
      // capabilities; intercept only registration, never construct participants here.
      let hook: RunPreparation | undefined;
      let provider: SnapshotProvider | undefined;
      plugin.init(viewer, {
        nodes: registry,
        scene: { getComponents: getComponentInstances },
        registerRunPreparation: (id: string, preparation: RunPreparation) => {
          expect(id).toBe('storage-locations');
          hook = preparation;
          return () => { hook = undefined; };
        },
      } as unknown as PluginContext);
      expect(hook).toBeDefined();
      const resets: Array<() => void> = [];
      hook!.prepare({
        resetState: fn => { resets.push(fn); },
        own: release => { releases.push(release); },
        events: { registerSnapshotProvider: (id: string, registered: SnapshotProvider) => {
          expect(id).toBe('storage.locations');
          provider = registered;
          return () => { provider = undefined; };
        } },
      } as SimRunPreparation);
      expect(provider).toBeDefined();
      const participants = provider!({ restoring: false });
      expect(participants.map(p => p.key)).toEqual(keys);
      const [pa, pb] = participants;
      const saved = pa.capture() as SnapshotJson;
      expect(b.model.occupy(1, { id: 18, gen: 2 }, 0, 'second')).toBeNull();
      const secondSaved = JSON.stringify(pb.capture());
      expect(a.model.vacate(0)).toEqual({ id: 17, gen: 1 });
      expect(pa.validate(saved)).toEqual([]);
      const prepared = pa.prepare(saved);
      expect(a.model.stock()).toBe(0);
      pa.commit(prepared);
      expect(pa.capture()).toEqual(saved);
      expect(a.model.stockByKey('first')).toBe(1);
      expect(JSON.stringify(pb.capture())).toBe(secondSaved);
      expect(b.model.stockByKey('second')).toBe(1);
      expect(resets).toHaveLength(1); resets.forEach(reset => reset());
      expect(a.model.stock()).toBe(0); expect(b.model.stock()).toBe(0);
    } finally {
      releases.reverse().forEach(release => release());
      plugin.dispose();
      booted.h.dispose();
    }
  }, 180_000);
});
