// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { Object3D } from 'three';
import { TooltipContentRegistry } from '../src/core/hmi/tooltip/tooltip-registry';
import { runSeamMatrix, type SeamProfile } from './helpers/seam-harness';

const profile: SeamProfile<{ registry: TooltipContentRegistry; nodes: Map<string, Object3D> }> = {
  seam: 'tooltip-node-claims',
  setup: () => ({ registry: new TooltipContentRegistry(), nodes: new Map() }),
  register({ registry, nodes }, { self }, key) {
    const node = new Object3D();
    nodes.set(key, node);
    const release = registry.registerNodeClaim(self.id, target => target === node);
    self.onDeactivate = release;
    self.onModelCleared = release;
    self.dispose = release;
  },
  callPoint() {},
  held: ({ registry, nodes }) => [...nodes.keys()].filter(key => registry.isNodeClaimed(nodes.get(key)!)),
  late(ctx, key) { expect(profile.held(ctx)).toContain(key); },
};

it('composes live predicates and releases each owner across its lifecycle', async () => {
  const result = await runSeamMatrix(profile, {
    'two-fakes': 'check', 'late-registration': 'check', 'release-on-disable': 'check',
    'release-on-model-clear': 'check', 'release-on-dispose': 'check',
    order: { na: 'Union has no precedence' },
    'deferred-import': { na: 'Predicates register synchronously' },
  });
  expect(Object.values(result).filter(cell => cell.status === 'failed')).toEqual([]);
});
