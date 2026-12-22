// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { Object3D } from 'three';
import '../src/behaviors/Source';
import { paramApplyOf } from '../src/core/engine/rv-component-registry';
import { PRIMITIVE_SCHEMA, primitiveDefaults, registerPrimitiveComponent } from '../src/core/engine/rv-primitive';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { createPlanningRegistry } from '../src/core/planning/rv-planning-registry';
import { ComponentParamsOwner } from '../src/plugins/planning-parameters/component-params-owner';
import { clearAllProblems } from '../src/core/hmi/problems-store';

it('9.14: the real planning/experiment declaration list rejects every Primitive field', async () => {
  registerPrimitiveComponent();
  expect(paramApplyOf('Primitive')).toBeNull();
  const registry = new NodeRegistry();
  const root = new Object3D(); root.name = 'Cell';
  const body = new Object3D(); body.name = 'Body'; root.add(body);
  body.userData.realvirtual = { Primitive: primitiveDefaults('Box') };
  setNodeId(body, 'concept-body');
  const source = new Object3D(); source.name = 'Source'; root.add(source);
  source.userData.realvirtual = { Source: { Interval: 3 } };
  setNodeId(source, 'concept-source');
  for (const node of [body, source]) {
    registry.registerNode(`Cell/${node.name}`, node);
    registry.registerNodeId(node);
  }
  const planning = createPlanningRegistry();
  const owner = new ComponentParamsOwner({ registry: planning, viewer: () => ({ registry }) });
  const targets = Object.keys(PRIMITIVE_SCHEMA).map(field => ({ address: '#concept-body', component: 'Primitive', field }));
  const positive = { address: '#concept-source', component: 'Source', field: 'Interval' };
  try {
    // The real declaration builder rejects even a stale document selection;
    // Source.Interval is the positive control, so an empty builder cannot pass.
    await owner.sceneReady([...targets, positive]);
    expect(planning.list().map(p => p.def.target)).toEqual([positive]);
    for (const { field } of targets) expect(owner.isSelectable('Primitive', field), field).toBe(false);
    // Experiments ask this same owner to declare hidden component factors.
    const verdicts = await owner.ensure(targets);
    expect(verdicts.every(v => !v.ok)).toBe(true);
    expect(planning.list().map(p => p.def.target)).toEqual([positive]);
    expect(owner.declaredKeys()).toHaveLength(1);
  } finally { owner.newDocument(); clearAllProblems(); }
});
