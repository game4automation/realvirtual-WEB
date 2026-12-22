// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { decodeIdentity } from '../src/core/engine/rv-decode-identity';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { exactPlacedAddress } from '../src/core/engine/rv-placed-path-address';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';

interface Spec { name: string; id: string; children?: Spec[]; placement?: boolean }
function file(name: string, specs: Spec[]) {
  const scene = new Object3D(); scene.name = name;
  const nodes: { name: string; children: number[]; extras: { realvirtual: Record<string, unknown> } }[] = [];
  const associations = new Map<Object3D, { nodes: number }>();
  const objects = new Map<string, Object3D>();
  const add = (spec: Spec, parent: Object3D): number => {
    const node = new Object3D(); node.name = spec.name; setNodeId(node, spec.id);
    if (spec.placement) setAssetReference(node, { assetId: spec.id });
    parent.add(node); objects.set(spec.id, node);
    const index = nodes.length;
    const json = { name: spec.name, children: [] as number[], extras: { realvirtual: structuredClone(node.userData.realvirtual) } };
    nodes.push(json); associations.set(node, { nodes: index });
    json.children = (spec.children ?? []).map(child => add(child, node));
    return index;
  };
  const roots = specs.map(spec => add(spec, scene));
  const identity = decodeIdentity({ scene, parser: { json: { scene: 0, scenes: [{ name, nodes: roots }], nodes }, associations } })!;
  return { scene, identity, node: (id: string) => objects.get(id)! };
}

function world(opts: { nested?: boolean; collision?: 'prefix' | 'target'; disabled?: boolean; absent?: boolean } = {}) {
  const layout = file('AuxScene', [{ name: 'Layout', id: 'layout', children: [
    { name: 'Follower', id: 'follower' }, { name: 'Cell_1', id: 'p', placement: true },
    ...(opts.collision === 'prefix' ? [{ name: 'Cell_1', id: 'q', placement: true }] : []),
  ] }]);
  const part = file('AuxScene', [{ name: 'Cell', id: 'cell', children: [
    { name: 'Slide', id: 'slide' },
    ...(opts.collision === 'target' ? [{ name: 'Slide', id: 'other-slide' }] : []),
    ...(opts.nested ? [{ name: 'Nested', id: 'b', placement: true }] : []),
  ] }]);
  const registry = new NodeRegistry();
  registry.registerDocument(layout.scene, '', layout.identity);
  const placement = layout.node('p');
  if (opts.disabled) setAssetReference(placement, { assetId: 'p', enabled: false });
  if (!opts.absent && !opts.disabled) {
    placement.add(part.scene);
    registry.registerOccurrence(placement, 'p', { identity: part.identity, contentRoot: part.scene });
  }
  const nested = file('AuxScene', [{ name: 'LeafRoot', id: 'leaf', children: [{ name: 'Tip', id: 'tip' }] }]);
  if (opts.nested) {
    part.node('b').add(nested.scene);
    registry.registerOccurrence(part.node('b'), 'p/b', { identity: nested.identity, contentRoot: nested.scene });
  }
  // The address resolver must never consult the lossy path/alias map.
  const exact = vi.spyOn(registry, 'getNodeExact').mockImplementation(() => { throw new Error('getNodeExact is forbidden'); });
  const name = vi.spyOn(registry, 'findNodeForUser').mockImplementation(() => { throw new Error('name search is forbidden'); });
  return { registry, layout, part, nested, placement, referrer: layout.node('follower'), exact, name };
}

describe('plan-2678 9.1 exactPlacedAddress', () => {
  it.each(['Layout/Cell_1/Slide', 'AuxScene/Layout/Cell_1/Slide'])(
    'proves the simple address for %s without edits or live path lookup', path => {
      const w = world(); const before = JSON.stringify(w.layout.scene.toJSON());
      expect(exactPlacedAddress(w.registry, w.referrer, path)).toEqual({ address: 'p#slide', node: w.part.node('slide') });
      expect(JSON.stringify(w.layout.scene.toJSON())).toBe(before);
      expect(w.exact).not.toHaveBeenCalled(); expect(w.name).not.toHaveBeenCalled();
    });
  it.each(['Layout/Cell_1/Nested/Tip', 'AuxScene/Layout/Cell_1/Nested/Tip'])(
    'recurses through both file identities for %s', path => {
      const w = world({ nested: true });
      expect(exactPlacedAddress(w.registry, w.referrer, path)).toEqual({ address: 'p/b#tip', node: w.nested.node('tip') });
    });
  it('uses the storing occurrence context and returns its relative address', () => {
    const w = world({ nested: true });
    expect(exactPlacedAddress(w.registry, w.referrer, 'Cell/Nested/Tip', { occurrence: 'p' }))
      .toEqual({ address: 'b#tip', node: w.nested.node('tip') });
  });
  it.each(['prefix', 'target'] as const)('rejects an authored alias collision in the %s index', collision => {
    const w = world({ collision });
    expect(exactPlacedAddress(w.registry, w.referrer, 'Layout/Cell_1/Slide')).toEqual({ reason: 'ambiguous' });
  });
  it.each(['Cell_1/Slide', 'AuxScene/Cell_1/Slide', 'Layout/Layout/Cell_1/Slide', 'Foo/Layout/Cell_1/Slide', 'Slide', 'Cell_1', 'Other/Cell_1/Slide', 'Layout/Missing/Slide', 'Layout/Cell_1/Tip', 'Layout/Cell_1/Slide_1'])(
    'rejects content-root-only, suffix, name and missing spellings: %s', path => {
      const w = world();
      expect(exactPlacedAddress(w.registry, w.referrer, path)).toEqual({ reason: 'no-exact-node' });
    });
  it('rejects a prefix that identifies an ordinary node rather than a placement', () => {
    const w = world();
    expect(exactPlacedAddress(w.registry, w.referrer, 'Layout/Follower/Slide')).toEqual({ reason: 'no-exact-node' });
  });
  it('reports an occurrence that has not materialised', () => {
    const w = world({ absent: true });
    expect(exactPlacedAddress(w.registry, w.referrer, 'Layout/Cell_1/Slide')).toEqual({ reason: 'not-materialised' });
  });
  it('reports a target in the identity that has not materialised', () => {
    const w = world(); w.registry.unregisterNodeId(w.part.node('slide'));
    expect(exactPlacedAddress(w.registry, w.referrer, 'Layout/Cell_1/Slide')).toEqual({ reason: 'not-materialised' });
  });
  it('reports a disabled placement without looking for its content', () => {
    const w = world({ disabled: true });
    expect(exactPlacedAddress(w.registry, w.referrer, 'Layout/Cell_1/Slide')).toEqual({ reason: 'disabled' });
  });
  it('rejects an owner outside any document', () => {
    const w = world();
    expect(exactPlacedAddress(w.registry, new Object3D(), 'Layout/Cell_1/Slide')).toEqual({ reason: 'no-exact-node' });
  });
});
