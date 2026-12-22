// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2580 round 2 — the save follows the op log for placed content:
 *
 *  - an `unsetField` (the Inspector's Revert, `ik.robot.setHomeJoints([])`) on placed
 *    content removes the field from the override record the BASE FILE stores, not only
 *    from the log's own overlay (node-identity 9, 12);
 *  - an edit of a component carried onto a directly placed root is stored in that
 *    placement's own override layer at the asset root's address — never as an own
 *    block that would shadow the carried component on reopen (R1-4, node-identity 9).
 */
import { describe, expect, it } from 'vitest';
import { Group, Object3D } from 'three';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { RV_CARRIED_ROOT_ID_KEY, RV_CARRIED_ROOT_KEYS_KEY } from '../src/core/engine/rv-carried-root-keys';
import { fieldOverrideTargetOf, overrideTargetOf } from '../src/core/ops/rv-reference-guard';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { bakeIntoGlb, type BakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import type { RvOp } from '../src/core/ops/rv-unified-ops';

type Rv = Record<string, unknown>;
let seq = 0;
const op = (o: Record<string, unknown>): RvOp => ({ id: `op-${++seq}`, ts: seq, schemaV: 1, ...o } as unknown as RvOp);
const unset = (nodePath: string, componentType: string, fieldName: string, prev: unknown): RvOp =>
  op({ kind: 'unsetField', nodePath, componentType, fieldName, prev });
const set = (nodePath: string, componentType: string, fieldName: string, value: unknown, prev?: unknown): RvOp =>
  op({ kind: 'setField', nodePath, componentType, fieldName, value, prev });

/** A JSON-only GLB: the rail placement (index 0) and a directly placed robot (index 1). */
function layoutGlb(railOverrides: Rv, directExtras: Rv = {}): Uint8Array {
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: 'Rail', extras: { realvirtual: { NodeId: 'plc-rail', AssetReference: { assetId: 'lib-rail', path: 'rail.glb' }, AssetOverrides: railOverrides } } },
      { name: 'Direct', extras: { realvirtual: { NodeId: 'plc-robot', AssetReference: { assetId: 'lib-robot', path: 'robot.glb' }, ...directExtras } } },
    ],
  };
  return rebuildGlbWithJson({ json, restOffset: 0, bytes: new Uint8Array(0) });
}

const resolver: BakeResolver = {
  locate(path) {
    if (path === 'Rail') return { kind: 'root', index: 0 };
    if (path === 'Direct') return { kind: 'root', index: 1 };
    if (path === 'Rail/Mount') return { kind: 'referenced', referenceNodePath: 'Rail', nodeId: 'mount', sourceKey: 'lib-rail', address: '#mount' };
    return null;
  },
  carriedRootAddress: (path, componentType) => (path === 'Direct' && componentType === 'RobotIK' ? '#robot-root' : null),
};

function savedNode(bytes: Uint8Array, index: number): Rv {
  return ((parseGlbChunks(bytes).json.nodes as Array<{ extras: { realvirtual: Rv } }>)[index]!.extras.realvirtual);
}

const SOCKET = { AssetReference: { assetId: 'lib-robot', path: 'robot.glb' } };

describe('plan-2580: materialise keeps the last unsetField per field', () => {
  it('an unset after a set is listed; a set after an unset clears it', () => {
    expect(materialise([set('A', 'RobotIK', 'HomeJoints', [1]), unset('A', 'RobotIK', 'HomeJoints', [1])]).unsetFields)
      .toEqual([{ nodePath: 'A', componentType: 'RobotIK', fieldName: 'HomeJoints' }]);
    const m = materialise([unset('A', 'RobotIK', 'HomeJoints', [1]), set('A', 'RobotIK', 'HomeJoints', [2])]);
    expect(m.unsetFields).toBeUndefined();
    expect(m.overlay.nodes.A).toEqual({ RobotIK: { HomeJoints: [2] } });
  });

  it('a later write of the placement\'s whole override record supersedes earlier unsets inside it', () => {
    const m = materialise([unset('Rail/Mount', 'RobotIK', 'HomeJoints', [1]), set('Rail', 'AssetOverrides', 'byAddress', {}, {})]);
    expect(m.unsetFields).toBeUndefined();
  });
});

describe('plan-2580: the bake removes an unset field from a stored override of placed content', () => {
  it('a Revert of the socket robot home leaves only the socket value', async () => {
    const base = layoutGlb({ byAddress: { '#mount': { ...SOCKET, RobotIK: { HomeJoints: [9, 9] } } } });
    const saved = await bakeIntoGlb(base, materialise([unset('Rail/Mount', 'RobotIK', 'HomeJoints', [9, 9])]), resolver);
    expect(savedNode(saved.glb, 0).AssetOverrides).toEqual({ byAddress: { '#mount': SOCKET } });
  });

  it('the last field of the last entry takes the empty record along', async () => {
    const base = layoutGlb({ byAddress: { '#mount': { RobotIK: { HomeJoints: [9] } } } });
    const saved = await bakeIntoGlb(base, materialise([unset('Rail/Mount', 'RobotIK', 'HomeJoints', [9])]), resolver);
    expect(savedNode(saved.glb, 0)).not.toHaveProperty('AssetOverrides');
  });

  it('after an own byAddress write (socket swap) the Revert applies on top and the op value stays untouched', async () => {
    const base = layoutGlb({ byAddress: { '#mount': SOCKET } });
    const next = { '#mount': { AssetReference: { assetId: 'lib-robot-b', path: 'b.glb' }, RobotIK: { HomeJoints: [7] } } };
    const swap = set('Rail', 'AssetOverrides', 'byAddress', next, { '#mount': SOCKET });
    const saved = await bakeIntoGlb(base, materialise([swap, unset('Rail/Mount', 'RobotIK', 'HomeJoints', [7])]), resolver);
    expect(savedNode(saved.glb, 0).AssetOverrides).toEqual({ byAddress: { '#mount': { AssetReference: { assetId: 'lib-robot-b', path: 'b.glb' } } } });
    expect(next['#mount'].RobotIK).toEqual({ HomeJoints: [7] });
  });

  it('own-file fields are not touched by an unset (unchanged semantics)', async () => {
    const base = layoutGlb({ byAddress: { '#mount': SOCKET } }, { Drive: { TargetSpeed: 5 } });
    const saved = await bakeIntoGlb(base, materialise([unset('Direct', 'Drive', 'TargetSpeed', 5)]), resolver);
    expect(savedNode(saved.glb, 1).Drive).toEqual({ TargetSpeed: 5 });
  });
});

describe('plan-2580 R1-4: an edit of a carried component on a placement root is an override', () => {
  it('setField goes into the placement\'s own override layer, not into an own RobotIK block', async () => {
    const saved = await bakeIntoGlb(layoutGlb({ byAddress: { '#mount': SOCKET } }),
      materialise([set('Direct', 'RobotIK', 'HomeJoints', [5, 5], [1, 1])]), resolver);
    const direct = savedNode(saved.glb, 1);
    expect(direct).not.toHaveProperty('RobotIK');
    expect(direct.AssetOverrides).toEqual({ byAddress: { '#robot-root': { RobotIK: { HomeJoints: [5, 5] } } } });
  });

  it('a Revert removes it again', async () => {
    const base = layoutGlb({ byAddress: { '#mount': SOCKET } }, { AssetOverrides: { byAddress: { '#robot-root': { RobotIK: { HomeJoints: [5] } } } } });
    const saved = await bakeIntoGlb(base, materialise([unset('Direct', 'RobotIK', 'HomeJoints', [5])]), resolver);
    expect(savedNode(saved.glb, 1)).not.toHaveProperty('AssetOverrides');
  });

  it('fieldOverrideTargetOf: carried component of an outermost placement root only', () => {
    const doc = new Group();
    const root = new Object3D(); root.name = 'Direct';
    setAssetReference(root, { assetId: 'lib-robot', path: 'robot.glb' });
    root.userData[RV_CARRIED_ROOT_KEYS_KEY] = ['RobotIK'];
    root.userData[RV_CARRIED_ROOT_ID_KEY] = 'robot-root';
    doc.add(root);
    expect(overrideTargetOf(root, doc)).toBeNull();
    expect(fieldOverrideTargetOf(root, 'RobotIK', doc)).toEqual({ referenceNode: root, nodeId: 'robot-root', address: '#robot-root' });
    expect(fieldOverrideTargetOf(root, 'Drive', doc)).toBeNull();
    delete root.userData[RV_CARRIED_ROOT_ID_KEY];
    expect(fieldOverrideTargetOf(root, 'RobotIK', doc)).toBeNull();
  });
});
