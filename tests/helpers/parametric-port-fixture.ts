// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { BoxGeometry, Group, MathUtils, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { canonicalJSON, computeCodeHash, computePartsHash, sha256Hex } from '../../src/core/engine/rv-parametric-hash';
import { collectParts, partHashEntries, parametricGeneratedNodeId } from '../../src/core/engine/rv-parametric-assembly';
import { setNodeId } from '../../src/core/engine/rv-node-id';

export const PORT_NAME = 'Snap-YP-robotmount';
export const FAMILY_ID = 'fixture-family';
export const PORT_RULE = `function generate(v) { return {
  instances: [{part:'Plate',name:'Carriage',positionMm:[v.L,0,0],rotationDeg:[0,25,0]}],
  nodes: [{name:'${PORT_NAME}',parent:'Carriage',positionMm:[0,405,0],rotationDeg:[17,0,31]}],
  components: [{node:'Carriage',type:'Drive',fields:{Direction:'LinearX',TargetSpeed:100}}]
}; }`;

export async function portFamily() {
  const asset = new Group(); asset.name = 'Axis';
  const family = new Group(); family.name = 'Family'; setNodeId(family, FAMILY_ID);
  const parts = new Group(); parts.name = '_Parts';
  parts.scale.setScalar(.001); parts.rotation.x = -Math.PI / 2;
  const plate = new Group(); plate.name = 'Plate';
  const geometry = new BoxGeometry(100, 100, 20), material = new MeshStandardMaterial();
  plate.add(new Mesh(geometry, material));
  parts.add(plate); family.add(parts); asset.add(family);
  const generated = new Group(); generated.name = '_Generated';
  generated.scale.copy(parts.scale); generated.quaternion.copy(parts.quaternion);
  const port = new Object3D(); port.name = PORT_NAME; port.position.y = 405;
  port.rotation.set(MathUtils.degToRad(17),0,MathUtils.degToRad(31));
  setNodeId(port,parametricGeneratedNodeId(FAMILY_ID,PORT_NAME));
  const carriage = new Group(); carriage.name = 'Carriage'; carriage.rotation.y = MathUtils.degToRad(25);
  setNodeId(carriage,parametricGeneratedNodeId(FAMILY_ID,'Carriage'));
  carriage.userData.realvirtual.Drive = {Direction:'LinearX',TargetSpeed:100};
  carriage.add(new Mesh(geometry,material),port); generated.add(carriage); family.add(generated);
  family.userData.realvirtual.ParametricComponent = {
    ApiVersion: 1, Params: [{ Name: 'L', Type: 'number', Unit: 'mm', Min: 0, Max: 1000, Default: 0 }],
    Values: { L: 0 }, Code: PORT_RULE, CodeHash: await computeCodeHash(PORT_RULE),
  };
  const oldHash = await sha256Hex(canonicalJSON({ApiVersion:1,CodeHash:await computeCodeHash(PORT_RULE),Values:{L:0},
    PartsHash:await computePartsHash(await partHashEntries(collectParts(parts))),FamilyId:FAMILY_ID}));
  return { asset, family, parts, generated, port, oldHash };
}

export function disposePortFixture(root: Object3D): void {
  root.traverse(n => {
    const mesh = n as Mesh;
    mesh.geometry?.dispose();
    for (const material of mesh.material ? Array.isArray(mesh.material) ? mesh.material : [mesh.material] : []) material.dispose();
  });
}
