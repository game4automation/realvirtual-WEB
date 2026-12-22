// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import '../src/core/engine/rv-lamp';
import { pickModeOf, registerComponent } from '../src/core/engine/rv-component-registry';
import { makeBehaviouralTest, makeOwnRoleResolver } from '../src/core/engine/rv-bake-pipeline';
import { computeSurvival, findClaimedNodesInRemovalSet } from '../src/core/engine/rv-bake-survival';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { bakeTree, group, uberMesh, withComponent } from './fixtures/bake-fixture';
import { registryFor } from './helpers/bake-survival';

registerComponent({
  type: 'BakeProbe', schema: {}, capabilities: { claimsNode: true },
  create: node => ({ node, isOwner: true, init() {} }),
});
registerComponent({
  type: 'BakeAnnotation', schema: {}, capabilities: { claimsNode: false },
  create: node => ({ node, isOwner: true, init() {} }),
});

it('recognizes a numbered instance as behavioural only when its base factory claims the node', () => {
  const isBehavioural = makeBehaviouralTest();
  expect(isBehavioural({ BakeProbe_1: {} })).toBe(true);
  expect(isBehavioural({ BakeProbe_2x: {} })).toBe(false);
  expect(isBehavioural({ BakeProbe_1: null })).toBe(false);
  expect(isBehavioural({ BakeAnnotation_1: {} })).toBe(false);
  expect(isBehavioural({ Unknown_1: {} })).toBe(false);
});

it('keeps the merge role of the exactly registered BakeAnnotation when BakeProbe_1 claims the node', () => {
  const roleOf = makeOwnRoleResolver();
  const node = withComponent(group('Mixed'), 'BakeAnnotation');
  expect(roleOf(node)).toBeUndefined();
  withComponent(node, 'BakeProbe_1');
  expect(roleOf(node)).toBe('merge');
});

it('gives Lamp_1 alone no own bake role or pick mode even though Lamp declares both', () => {
  const roleOf = makeOwnRoleResolver();
  const exact = withComponent(group('Exact'), 'Lamp');
  expect(roleOf(exact)).toBe('keep');
  expect(pickModeOf(exact)).toBe('select');

  // bewusst, siehe LOP #950 (plan-2742 Entscheidung B)
  const numbered = withComponent(group('Numbered'), 'Lamp_1');
  expect(roleOf(numbered)).toBeUndefined();
  expect(pickModeOf(numbered)).toBe('none');
});

it('protects BakeProbe_1 alone from removal during destructive bake but removes BakeAnnotation_1', async () => {
  const root = group('Cell');
  const owner = withComponent(group('Owner'), 'BakeProbe_1', { Index: 1 });
  const annotation = withComponent(group('Annotation'), 'BakeAnnotation_1');
  const uber = new RVUberMaterial(false);
  root.add(owner, annotation, uberMesh(uber, 'geometry'));
  const survival = computeSurvival(root, registryFor(root));
  expect(survival.reasonOf(owner)).toBe('component');
  expect(survival.survives(annotation)).toBe(false);
  // Unknown object extras also survive. The independent removal guard must know this factory.
  expect(findClaimedNodesInRemovalSet({ ...survival, removalTops: [owner, annotation] })).toEqual([owner]);
  const baked = await bakeTree(root, {
    uber, destructive: true, incomingRoles: survival.incoming, survives: node => survival.survives(node),
  });
  try {
    expect(baked.chunks.length).toBeGreaterThan(0);
    const kept = baked.template.getObjectByName('Owner');
    expect(kept?.parent).toBe(baked.template);
    expect(kept?.userData.realvirtual).toEqual({ BakeProbe_1: { Index: 1 } });
    expect(baked.template.getObjectByName('Annotation')).toBeUndefined();
  } finally { baked.dispose(); uber.dispose(); }
});
