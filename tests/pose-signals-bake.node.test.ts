// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import '../src/core/engine/rv-pose-signals';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { computeSurvival, REFERENCE_BAKE_TARGETS } from '../src/core/engine/rv-bake-survival';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { bakeTree, group, uberMesh, withComponent } from './fixtures/bake-fixture';
import { poseRef } from './helpers/pose-signals-fixture';

it.each(['Source', 'Reference'])('declares %s as a merge target without a plugin claim', field => {
  expect(REFERENCE_BAKE_TARGETS).toContainEqual({ component: 'PoseSignals', field, kind: 'ref', bakeTarget: 'merge' });
});

it.each([false, true])('destructive bake retains otherwise unclaimed pose targets; nested occurrence=%s', async nested => {
  const root = group('Cell'); setNodeId(root, 'cell');
  const placement = group('Placement'); setNodeId(placement, 'placement'); root.add(placement);
  const socket = group('Socket'); setNodeId(socket, 'socket'); placement.add(socket);
  const source = group('BareSource'); setNodeId(source, 'source');
  const reference = group('BareReference'); setNodeId(reference, 'reference');
  (nested ? socket : root).add(source, reference);
  const prefix = nested ? 'placement/socket' : '';
  const owner = withComponent(group('Pose'), 'PoseSignals', {
    Source: poseRef(`${prefix}#source`), Frame: 'Node', Reference: poseRef(`${prefix}#reference`),
  });
  setNodeId(owner, 'owner'); root.add(owner);
  const uber = new RVUberMaterial(false); root.add(uberMesh(uber, 'geometry'));
  if (nested) {
    setAssetReference(placement, { assetId: 'outer', embedded: true });
    setAssetReference(socket, { assetId: 'inner', embedded: true });
  }
  const registry = new NodeRegistry(); registry.registerDocument(root);
  if (nested) {
    registry.registerOccurrence(placement, 'placement');
    registry.registerOccurrence(socket, 'placement/socket');
  }
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const survival = computeSurvival(root, registry);
  expect(survival.reasonOf(source)).toBe('referenced');
  expect(survival.reasonOf(reference)).toBe('referenced');
  const baked = await bakeTree(root, {
    uber, destructive: true, incomingRoles: survival.incoming,
    survives: node => survival.survives(node),
  });
  try {
    const names: string[] = []; baked.template.traverse(n => names.push(n.name));
    expect(names).toContain('BareSource'); expect(names).toContain('BareReference');
    expect(baked.chunks.length).toBeGreaterThan(0);
    expect(baked.chunks.every(chunk => !chunk.key.startsWith('mover:Bare'))).toBe(true);
  } finally { baked.dispose(); uber.dispose(); }
});
