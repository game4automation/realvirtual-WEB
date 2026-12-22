// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D, Vector3 } from 'three';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { setComponentInstance } from '../../src/core/engine/rv-component-instances';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { DriveDirection } from '../../src/core/engine/rv-coordinate-utils';
import { RVStorageLocation, RVStorageLocations } from '../../src/core/storage-locations/rv-storage-locations';
import { poseOf } from '../../src/core/storage-locations/rv-storage-frame';

function fixture() {
  const node = new Object3D();
  const registry = new NodeRegistry();
  setNodeId(node, 'storage');
  registry.registerNodeId(node, 'rack');
  const storage = new RVStorageLocations(node);
  Object.assign(storage, {
    Aisles: 2, Columns: 2, Levels: 2, Sides: 'Two',
    FirstColumnOffset: 900, ColumnPitch: 1000, FirstLevelOffset: 200,
    LevelPitch: 500, SideDepth: 600, AislePitch: 4000,
  });
  const init = () => storage.init({ registry } as ComponentContext);
  return { node, storage, registry, init };
}

function expectPose(actual: ReturnType<typeof poseOf>, expected: number[]) {
  expect(actual).not.toBeNull();
  expect(actual!.x).toBeCloseTo(expected[0], 7);
  expect(actual!.y).toBeCloseTo(expected[1], 7);
  expect(actual!.z).toBeCloseTo(expected[2], 7);
}

describe('storage frame (2475 step 2.3)', () => {
  it('handles nested offsets, rotations, scale, both sides and the second aisle in an oriented reference', () => {
    const { node, storage, init } = fixture();
    const outer = new Object3D();
    outer.position.set(10, 2, 3);
    outer.rotation.y = Math.PI / 2;
    outer.add(node);
    node.position.set(1, 2, 3);
    node.rotation.y = Math.PI / 2;
    node.scale.setScalar(2);
    const ref = new Object3D();
    ref.position.set(5, 1, -2);
    ref.rotation.y = Math.PI / 2;
    ref.scale.setScalar(3);
    init();
    expectPose(poseOf(storage, 3, ref), [5200, 4400, 11800]);
    expectPose(storage.poseOf(7, ref), [2800, 4400, 11800]);
    expectPose(storage.poseOf(11, ref), [-2800, 4400, 11800]);
    // No world pose captured at initialization: moving the ancestor is immediate.
    outer.position.x += 2;
    expectPose(storage.poseOf(11, ref), [-2800, 4400, 13800]);
  });

  it('keeps geometry and layout edits pending until reset and rejects invalid slots', () => {
    const { storage, init } = fixture();
    const ref = new Object3D();
    expect(storage.poseOf(0, ref)).toBeNull();
    init();
    storage.FirstColumnOffset = 5000;
    storage.Layout = 'Nodes';
    expectPose(storage.poseOf(0, ref), [900, 200, -600]);
    for (const slot of [-1, 0.5, 16, NaN, Infinity]) expect(storage.poseOf(slot, ref)).toBeNull();
    storage.Layout = 'Grid';
    storage.reset();
    expectPose(storage.poseOf(0, ref), [5000, 200, -600]);
    storage.Layout = 'Nodes'; storage.reset();
    expect(storage.poseOf(0, ref)).toBeNull();
    storage.dispose();
    expect(storage.poseOf(0, ref)).toBeNull();
  });

  it('resolves marker addresses in their document, survives renames and returns null for a missing target', () => {
    const { node, storage, registry, init } = fixture();
    const branch = new Object3D(); node.add(branch);
    branch.position.set(1, 2, 3);
    const marker = new Object3D(); branch.add(marker);
    marker.name = 'same'; marker.position.set(-2, 1, 4);
    setNodeId(marker, 'place'); registry.registerNodeId(marker, 'rack');
    const component = new RVStorageLocation(marker);
    component.Enabled = true; component.Group = 0;
    setComponentInstance(marker, component);
    // Same id and name in a different occurrence must never win.
    const other = new Object3D(); other.name = 'same';
    setNodeId(other, 'place'); registry.registerNodeId(other, 'other-rack');
    storage.Layout = 'Nodes'; init();
    const ref = new Object3D(); ref.position.set(0, 1, 0);
    ref.rotation.y = Math.PI / 2; ref.scale.setScalar(2);
    expectPose(storage.poseOf(0, ref), [7000, 2000, -1000]);
    marker.name = 'renamed'; branch.position.z += 2;
    expectPose(storage.poseOf(0, ref), [9000, 2000, -1000]);
    registry.unregisterNodeId(marker);
    expect(storage.poseOf(0, ref)).toBeNull();
  });

  for (const scale of [0.001, 2]) for (const direction of [DriveDirection.LinearX, DriveDirection.LinearY, DriveDirection.LinearZ]) {
    it(`reaches the place with a real ${direction} drive at scale ${scale}`, () => {
      const { node, storage, init } = fixture();
      node.position.set(4, 2, -3); node.rotation.y = Math.PI / 3;
      node.scale.setScalar(scale);
      const ref = new Object3D(); node.add(ref);
      const axis = new Object3D(); ref.add(axis);
      Object.assign(storage, { Aisles: 1, Columns: 1, Levels: 1, Sides: 'One',
        FirstColumnOffset: direction === DriveDirection.LinearX ? 1900 : 0,
        FirstLevelOffset: direction === DriveDirection.LinearY ? 1900 : 0,
        SideDepth: direction === DriveDirection.LinearZ ? 1900 : 0 });
      init();
      const drive = new RVDrive(axis); drive.Direction = direction; drive.initDrive();
      const p = storage.poseOf(0, ref)!;
      const mm = direction === DriveDirection.LinearX ? p.x : direction === DriveDirection.LinearY ? p.y : p.z;
      expect(Math.abs(mm)).toBeCloseTo(1900 * scale, 7);
      drive.applySyncData(mm);
      // The drive node is itself at the computed place, in physical world space.
      expectPose(storage.poseOf(0, axis), [0, 0, 0]);
      expect(axis.getWorldPosition(new Vector3()).distanceTo(ref.getWorldPosition(new Vector3())))
        .toBeCloseTo(1.9 * scale, 9);
    });
  }
});
