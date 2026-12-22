// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Matrix4, type Object3D } from 'three';
import { assertRigidPlacementFrame } from '../src/core/engine/rv-rigid-frame';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { classifyCommandOutcome } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { snapFrameFixture, type SnapFrameFixture } from './helpers/snap-frame-fixture';

let w: SnapFrameFixture | null = null;
afterEach(() => {w?.dispose();w=null;resetProblemsForTests();});
function sceneSnapshot(root: Object3D) {
  const nodes: unknown[] = [];
  root.traverse(n => nodes.push([n.uuid,n.parent?.uuid,n.matrix.toArray()]));
  return nodes;
}

describe('snapAttach validates the resulting world frame', () => {
  it.each([
    ['scaled snap',{targetScale:[.001,.001,.001] as [number,number,number]}],
    ['scaled outer placement',{outerScale:2}],
    ['non-uniform snap',{targetScale:[2,1,1] as [number,number,number]}],
    ['mirrored snap',{targetScale:[-1,1,1] as [number,number,number]}],
    ['degenerate snap',{targetScale:[0,0,0] as [number,number,number]}],
  ] as const)('refuses %s for UI and MCP, with Problems and no scene/history mutation', async (_label,opts) => {
    w = await snapFrameFixture(opts);
    const root = w.viewer.currentModelRoot!;
    const host = w.planner.getPlacedRootById('host')!;
    expect(w.planner.findPlacedAncestor(host.parent!)).toBeNull();
    const hostScale = 'outerScale' in opts ? opts.outerScale : 1;
    expect(host.scale.toArray()).toEqual([hostScale, hostScale, hostScale]);
    const snap = w.viewer.registry!.getNodeByAddress('Axis-port', 'host')!;
    expect(snap).toBeTruthy();
    expect(snap.scale.toArray()).toEqual('targetScale' in opts ? opts.targetScale : [1, 1, 1]);
    const expectedScale = 'targetScale' in opts ? opts.targetScale.map(Math.abs) : [2, 2, 2];
    snap.updateWorldMatrix(true, false);
    const elements = snap.matrixWorld.elements;
    expect([0, 4, 8].map(offset => Math.hypot(...elements.slice(offset, offset + 3)))).toEqual(expectedScale);
    expect(assertRigidPlacementFrame(snap.matrixWorld)).toMatchObject({ ok: false });
    const before = sceneSnapshot(root);
    const ops = w.store.document!.opCount;
    const instances = w.viewer.bakeRegistry.instances.size;
    const undo = w.store.document!.describeUndo();
    const added = w.boot.added.length;
    for (const origin of ['ui','mcp'] as const) {
      const result = await w.run(origin);
      expect(result).toMatchObject({ok:false,kind:'refused',reason:expect.stringContaining('Snap-ZP-fixture'),details:{code:'snap-target-scaled',part:'Robot'}});
      expect(classifyCommandOutcome(result,null)).toMatchObject({status:'failed',kind:'refused'});
      expect(sceneSnapshot(root)).toEqual(before);
      expect(w.store.document!.opCount).toBe(ops);
      expect(w.store.document!.describeUndo()).toEqual(undo);
      expect(w.viewer.bakeRegistry.instances.size).toBe(instances);
      expect(w.boot.added.length).toBe(added);
      expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({code:'snap-target-scaled',severity:'error',
        detail:expect.stringMatching(/Robot.*Snap-ZP-fixture.*scale/)} )]));
    }
    w.viewer.clearModel();
    expect(getProblems().some(p => p.code === 'snap-target-scaled')).toBe(false);
  });

  it.each([undefined, 1])('accepts a rigid target (outer scale: %s) and creates one undo step', async outerScale => {
    w = await snapFrameFixture({ outerScale });
    const before = w.store.document!.opCount;
    const result = await w.run();
    expect(result.ok).toBe(true); if (!result.ok) throw new Error(result.reason);
    const id = (result.value as {id:string}).id;
    const placed = w.planner.getPlacedRootById(id)!;
    placed.updateWorldMatrix(true,false);
    expect(assertRigidPlacementFrame(placed.matrixWorld)).toEqual({ok:true});
    expect(w.store.document!.opCount-before).toBe(1);
    expect(getProblems().some(p => p.code === 'snap-target-scaled')).toBe(false);
    await w.store.document!.undo(); expect(w.planner.getPlacedRootById(id)).toBeFalsy();
    await w.store.document!.redo(); expect(w.planner.getPlacedRootById(id)).toBeTruthy();
  });

  it('detects shear, non-finite and near-zero frames and allows rigid rotation/translation', () => {
    const shear = new Matrix4(); shear.elements[4] = .3;
    expect(assertRigidPlacementFrame(shear)).toMatchObject({ok:false});
    const nonFinite = new Matrix4(); nonFinite.elements[12] = NaN;
    expect(assertRigidPlacementFrame(nonFinite)).toMatchObject({ok:false,reason:'degenerate'});
    expect(assertRigidPlacementFrame(new Matrix4().makeScale(1e-12,1e-12,1e-12))).toMatchObject({ok:false,reason:'degenerate'});
    expect(assertRigidPlacementFrame(new Matrix4().makeRotationY(.7).setPosition(2,3,4))).toEqual({ok:true});
  });
});
