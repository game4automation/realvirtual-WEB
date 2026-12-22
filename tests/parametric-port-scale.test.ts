// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Group, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { assemble, parametricGeneratedNodeId } from '../src/core/engine/rv-parametric-assembly';
import type { BuildPlan } from '../src/core/engine/rv-parametric-generator';
import { getBlueprintExecutor, registerBlueprintExecutor } from '../src/core/engine/rv-parametric-blueprint';
import { compensateParametricPorts } from '../src/core/engine/rv-parametric-port-scale';
import { getNodeId } from '../src/core/engine/rv-node-id';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { RVDrive } from '../src/core/engine/rv-drive';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { disposePortFixture, portFamily, PORT_NAME, FAMILY_ID } from './helpers/parametric-port-fixture';

afterEach(resetProblemsForTests);
const plan = (): BuildPlan => ({ instances: [{part:'Plate',name:'Carriage',positionMm:[120,0,0],rotationDeg:[13,25,7]}],
  nodes: [{name:PORT_NAME,parent:'Carriage',positionMm:[0,405,0],rotationDeg:[17,0,31]},
    {name:'Socket',parent:'Carriage',positionMm:[50,405,0]}],
  components: [{node:'Socket',type:'AssetSocket',fields:{Accepts:['robotmount']}},
    {node:'Carriage',type:'Drive',fields:{Direction:'LinearX',TargetSpeed:100}}], messages:[] });

describe('family ports at scale one', () => {
  it('keeps authored positions, rotations, ids and drive mm, including rotated ancestors and the baked path', async () => {
    const f = await portFamily();
    const p = plan();
    const result = assemble(f.parts, p, {familyId:FAMILY_ID,validateComponent:() => null});
    if (!result.ok) throw new Error(result.error.message);
    const port = result.root.getObjectByName(PORT_NAME)!;
    const carriage = result.root.getObjectByName('Carriage')!;
    const expected = new Object3D(); expected.position.copy(port.position); expected.quaternion.copy(port.quaternion);
    carriage.add(expected); result.root.updateMatrixWorld(true);
    expect(port.position.toArray()).toEqual([0,405,0]);
    expect(port.quaternion.toArray()).toEqual(expected.quaternion.toArray());
    expect(port.getWorldPosition(new Vector3()).distanceTo(expected.getWorldPosition(new Vector3()))).toBeLessThan(1e-12);
    expect(port.getWorldQuaternion(new Quaternion()).angleTo(expected.getWorldQuaternion(new Quaternion()))).toBeLessThan(1e-7);
    for (const s of port.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(1,10);
    expect(result.root.getObjectByName('Socket')!.getWorldScale(new Vector3()).x).toBeCloseTo(1,10);
    expect(getNodeId(port)).toBe(parametricGeneratedNodeId(FAMILY_ID,PORT_NAME));
    expect(carriage.position.x).toBe(120);
    expect(carriage.userData.realvirtual.Drive).toEqual(p.components[1].fields);
    carriage.remove(expected);
    const scene = new Scene();
    const bakeRegistry = new BakeRegistry();
    const loaded = await loadBakedGLB('port-scale.glb',scene,{data:await objectToGlb(result.root),bakeRegistry});
    const bakedPort = loaded.root.getObjectByName(PORT_NAME)!;
    expect(bakedPort).toBeTruthy();
    for (const s of bakedPort.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(1,6);
    bakeRegistry.releaseAll(); loaded.bakedAsset!.dispose();
    disposePortFixture(f.asset);
  });

  it('keeps physical drive travel in mm while the compensated port follows its ancestor', async () => {
    const f = await portFamily();
    const result = assemble(f.parts,plan(),{validateComponent:() => null});
    if (!result.ok) throw new Error(result.error.message);
    const carriage = result.root.getObjectByName('Carriage')!, port = result.root.getObjectByName(PORT_NAME)!;
    const drive = new RVDrive(carriage); drive.Direction = DriveDirection.LinearX; drive.initDrive();
    drive.applySyncData(0); result.root.updateMatrixWorld(true);
    const start = port.getWorldPosition(new Vector3());
    drive.applySyncData(740); result.root.updateMatrixWorld(true);
    expect(port.getWorldPosition(new Vector3()).distanceTo(start)).toBeCloseTo(.74,9);
    expect(drive.positionToLocalOffset(740)).toBeCloseTo(740,9);
    for (const s of port.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(1,9);
    drive.dispose(); disposePortFixture(f.asset);
  });

  it('reports a non-leaf port and keeps its subtree scale', async () => {
    const f = await portFamily(); const p = plan();
    p.nodes.push({name:'Child',parent:PORT_NAME,positionMm:[0,0,0]});
    const result = assemble(f.parts,p,{validateComponent:() => null});
    if (!result.ok) throw new Error(result.error.message);
    expect(result.root.getObjectByName(PORT_NAME)!.scale.toArray()).toEqual([1,1,1]);
    expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({code:'parametric-port-not-leaf',severity:'warning'})]));
    disposePortFixture(f.asset);
  });

  it.each([[.001,.002,.001],[-.001,.001,.001],[0,0,0],[1e-10,1e-10,1e-10]])('reports invalid ancestors %j without compensation', async (x,y,z) => {
    const f = await portFamily(); f.parts.scale.set(x,y,z);
    const result = assemble(f.parts,plan(),{validateComponent:() => null});
    if (!result.ok) throw new Error(result.error.message);
    expect(result.root.getObjectByName(PORT_NAME)!.scale.toArray()).toEqual([1,1,1]);
    expect(getProblems().some(p => p.code === 'parametric-port-frame-invalid' && p.severity === 'error')).toBe(true);
    disposePortFixture(f.asset);
  });

  it.each(['native','blueprint'] as const)('keeps metre-frame %s serialization byte-identical', async kind => {
    const port = new Object3D(); port.name = PORT_NAME; port.rotation.set(.2,.3,.4); port.position.set(.2,.4,.6);
    const p: BuildPlan = {instances:[],nodes:[],components:[],messages:[]};
    const executor = getBlueprintExecutor();
    if (kind === 'native') p.native = {ok:true,roots:[port],parts:new Map([[PORT_NAME,port]]),components:[],messages:[],
      ownedGeometries:[],ownedMaterials:[],ownedTextures:[],vertices:0,uniqueVertices:0,problems:[]};
    else {
      p.blueprint = {version:1,parts:[{name:PORT_NAME,role:'snap',positionMm:[200,400,600]}],ops:[]};
      registerBlueprintExecutor(() => ({ok:true,roots:[port],parts:new Map([[PORT_NAME,port]]),ownedGeometries:[],ownedMaterials:[],vertices:0}));
    }
    try {
      const before = {position:port.position.toArray(),rotation:port.quaternion.toArray(),scale:port.scale.toArray()};
      const result = assemble(null,p); if (!result.ok) throw new Error(result.error.message);
      expect({position:port.position.toArray(),rotation:port.quaternion.toArray(),scale:port.scale.toArray()}).toEqual(before);
      const bytes = await objectToGlb(result.root);
      expect(compensateParametricPorts(result.root)).toEqual([]);
      expect(new Uint8Array(await objectToGlb(result.root))).toEqual(new Uint8Array(bytes));
    } finally { registerBlueprintExecutor(executor); }
  });

  it('rejects nested negative scales even when two mirrors would cancel', () => {
    const root = new Group(), a = new Group(), b = new Group(), port = new Object3D(); port.name = PORT_NAME;
    a.scale.set(-1,1,1); b.scale.set(-1,1,1); root.add(a); a.add(b); b.add(port);
    expect(compensateParametricPorts(root)).toMatchObject([{code:'parametric-port-frame-invalid'}]);
    expect(port.scale.toArray()).toEqual([1,1,1]);
  });
});
