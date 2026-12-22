// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { computeCodeHash } from '../../src/core/engine/rv-parametric-hash';
import { resolveFamilyInputs } from '../../src/core/engine/rv-parametric-family';

export const CONSENT_FAMILY_ID = 'consent-axis-family';
export const CONSENT_GENERATOR = `function generate(v) {
  var instances = [];
  for (var i = 0; i < v.Carriages; i++) instances.push({ part: 'Carriage', name: 'Carriage_' + i, positionMm: [i * 200, 0, 0] });
  return { instances: instances, nodes: [], messages: [] };
}`;

export async function consentFamilyAsset(code = CONSENT_GENERATOR): Promise<Group> {
  const root = new Group(); root.name = 'AxisAsset';
  const family = new Group(); family.name = 'Axis'; setNodeId(family, CONSENT_FAMILY_ID);
  family.userData.realvirtual.ParametricComponent = {
    ApiVersion: 1, Code: code, CodeHash: await computeCodeHash(code),
    Params: [{ Name: 'Carriages', Type: 'int', Min: 1, Max: 4, Default: 1 }], Values: { Carriages: 1 },
  };
  const parts = new Group(); parts.name = '_Parts';
  const part = new Group(); part.name = 'Carriage';
  part.add(new Mesh(new BoxGeometry(50, 20, 20), new MeshStandardMaterial()));
  parts.add(part);
  const generated = new Group(); generated.name = '_Generated';
  const base = new Mesh(new BoxGeometry(50, 20, 20), new MeshStandardMaterial()); base.name = 'SavedBase';
  generated.add(base); family.add(parts, generated); root.add(family);
  family.userData.realvirtual.ParametricComponent.BakedInputHash = (await resolveFamilyInputs(family)).inputHash;
  return root;
}
