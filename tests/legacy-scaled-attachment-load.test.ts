// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, Quaternion, Vector3 } from 'three';
import { getAssetOverrides, getAssetReference } from '../src/core/engine/rv-asset-reference';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { compensateParametricPorts } from '../src/core/engine/rv-parametric-port-scale';
import { reportLegacyPlacementFrame } from '../src/core/engine/rv-rigid-frame-problems';
import { portFamily, disposePortFixture } from './helpers/parametric-port-fixture';
import { snapFrameFixture, type SnapFrameFixture } from './helpers/snap-frame-fixture';
import { toArrayBuffer } from './helpers/nested-placement-fixture';

let w: SnapFrameFixture | null = null;
afterEach(() => {w?.dispose();w=null;resetProblemsForTests();});

describe('legacy scaled attachments are diagnosed without migration', () => {
  it('scaled static placement without mechanism -> no warning', async () => {
    w = await snapFrameFixture({ legacy: true, legacyMechanism: false });
    const placement = w.viewer.registry!.getNodeByAddress('legacy-robot')!;
    expect(w.viewer.bakeRegistry.instanceOf(placement)?.baked.destructive).toBe(true);
    expect(placement.getWorldScale(new Vector3()).x).toBeCloseTo(.001, 8);
    expect(getProblems().some(p => p.code === 'placement-frame-scaled')).toBe(false);
    expect(w.store.document!.opCount).toBe(0);
  });

  it.each(['Drive', 'RobotIK', 'AssetSocket'])('warns for a scaled placement containing %s and clears when it becomes static', component => {
    const placement = new Object3D();
    placement.name = 'Scaled mechanism';
    placement.scale.setScalar(.001);
    const child = new Object3D();
    child.userData.realvirtual = { [component]: {} };
    placement.add(child);
    reportLegacyPlacementFrame(placement, 'mechanism');
    expect(getProblems()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'placement-frame:mechanism', code: 'placement-frame-scaled', severity: 'warning' }),
    ]));
    delete child.userData.realvirtual[component];
    reportLegacyPlacementFrame(placement, 'mechanism');
    expect(getProblems().some(p => p.id === 'placement-frame:mechanism')).toBe(false);
    expect(placement.scale.toArray()).toEqual([.001, .001, .001]);
  });

  it('loads the baked robot unchanged, warns, saves unchanged, and clears on model teardown', async () => {
    w = await snapFrameFixture({legacy:true});
    const robot = w.viewer.registry!.getNodeByAddress('legacy-robot')!;
    expect(w.viewer.bakeRegistry.instanceOf(robot)?.baked.destructive).toBe(true);
    expect(robot.getWorldScale(new Vector3()).x).toBeCloseTo(.001,8);
    const before = robot.matrix.toArray(); const ref = structuredClone(getAssetReference(robot));
    expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({code:'placement-frame-scaled',severity:'warning',
      detail:expect.stringMatching(/LegacyCRX.*0\.001.*remove and attach again/)} )]));
    expect(getAssetOverrides(w.planner.getPlacedRootById('host')!)).toBeNull();
    expect(w.store.document!.opCount).toBe(0);
    const poseIds = ['legacy-robot','belt-a','belt-b','vacuum-tool'];
    const poses = poseIds.map(id => {
      const node = w!.viewer.registry!.getNodeByAddress(id)!; node.updateWorldMatrix(true,true);
      return node.matrixWorld.toArray();
    });
    const tcp = w.viewer.registry!.getNodeByAddress('tool-tcp','vacuum-tool')!;
    expect(tcp).toBeTruthy(); const tcpPose = tcp.matrixWorld.toArray();
    const saved = await bakeIntoGlb(w.bytes,materialise([...w.store.document!.ops]),makeRegistryBakeResolver(w.viewer.registry!,[]));
    expect(new Uint8Array(saved.glb)).toEqual(new Uint8Array(w.bytes));
    expect(robot.matrix.toArray()).toEqual(before);
    expect(getAssetReference(robot)).toEqual(ref);
    await w.viewer.loadModel('legacy-saved.glb',{data:toArrayBuffer(saved.glb)}); await w.viewer.whenSceneReady();
    expect(w.viewer.registry!.getNodeByAddress('legacy-robot')!.getWorldScale(new Vector3()).x).toBeCloseTo(.001,8);
    poseIds.forEach((id,i) => {
      const node = w!.viewer.registry!.getNodeByAddress(id)!; node.updateWorldMatrix(true,true);
      expect(node.matrixWorld.toArray()).toEqual(poses[i]);
    });
    expect(w.viewer.registry!.getNodeByAddress('tool-tcp','vacuum-tool')!.matrixWorld.toArray()).toEqual(tcpPose);
    w.viewer.clearModel();
    expect(getProblems().some(p => p.code === 'placement-frame-scaled')).toBe(false);
  });

  it.each(['BeltConveyor chain','VacuumTool flange/TCP'])('keeps %s port world position and orientation through scale-only compensation', async label => {
    const f = await portFamily(); f.generated.position.set(.2,.3,.4); f.generated.rotation.set(.4,-.2,.3);
    f.port.name = label.startsWith('Vacuum') ? 'Snap-ZP-robottcp' : 'Snap-ZP-convroll';
    f.port.rotation.set(.1,.2,.3);
    f.asset.updateMatrixWorld(true);
    const position = f.port.getWorldPosition(new Vector3());
    const orientation = f.port.getWorldQuaternion(new Quaternion());
    const id = f.port.userData.realvirtual?.NodeId;
    expect(compensateParametricPorts(f.generated)).toEqual([]); f.asset.updateMatrixWorld(true);
    expect(f.port.getWorldPosition(new Vector3()).distanceTo(position)).toBeLessThan(1e-12);
    expect(f.port.getWorldQuaternion(new Quaternion()).angleTo(orientation)).toBeLessThan(1e-7);
    expect(f.port.userData.realvirtual?.NodeId).toBe(id);
    disposePortFixture(f.asset);
  });
});
