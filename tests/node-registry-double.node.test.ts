// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { nodeRegistryDouble } from './fixtures/node-registry-double';

describe('shared NodeRegistry double lookups', () => {
  it('resolves seeded exact paths and root addresses without guessing', () => {
    const node = new Object3D();
    setNodeId(node, 'part');
    const double = nodeRegistryDouble({ nodes: { 'Root/Part': node } });
    expect(double.getNodeExact('Root/Part')).toBe(node);
    expect(double.getNodeExact('Part')).toBeNull();
    expect(double.getNodeByAddress('part')).toBe(node);
    expect(double.getAddressForNode(node)).toBe('#part');
    expect(double.getPathForNode(node)).toBe('Root/Part');
    expect(double.getNodeByAddress('part', 'other')).toBeNull();
    expect(double.resolveRefInOccurrence('', { address: '#part' }))
      .toEqual({ status: 'resolved', node, address: '#part', via: 'address' });
  });

  it('keeps shared ids in separate occurrences and preserves unresolved references', () => {
    const registry = new NodeRegistry();
    const first = new Object3D();
    const second = new Object3D();
    for (const [node, occurrence] of [[first, 'a'], [second, 'b/nested']] as const) {
      setNodeId(node, 'part');
      registry.registerNodeId(node, occurrence);
    }
    const double = nodeRegistryDouble({ registry });
    expect(double.getNodeByAddress('part', 'a')).toBe(first);
    expect(double.getNodeByAddress('part', 'b/nested')).toBe(second);
    expect(double.getAddressForNode(first)).toBe('a#part');
    expect(double.getAddressForNode(second)).toBe('b/nested#part');
    expect(double.resolveRefInOccurrence('b', { address: 'nested#part' }))
      .toEqual({ status: 'resolved', node: second, address: 'b/nested#part', via: 'address' });
    expect(double.resolveRefInOccurrence('a', { address: '#missing' }))
      .toEqual({ status: 'unresolved', reason: 'missing', address: 'a#missing' });
    expect(double.resolveRefInOccurrence('a', { unresolvedPath: 'Part', reason: 'ambiguous' }))
      .toEqual({ status: 'unresolved', reason: 'ambiguous', path: 'Part' });
    expect(double.resolveRefInOccurrence('a', 'Part'))
      .toEqual({ status: 'unresolved', reason: 'no-identity', path: 'Part' });
  });
});
