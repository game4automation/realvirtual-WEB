// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { applySchema, removeComponentInstance, resolveComponentRefs, setComponentInstance } from '../src/core/engine/rv-component-registry';
import { clearResolvedReferences, recordResolvedReference, resolvedReferences, resolvedReferenceHolders } from '../src/core/engine/rv-resolved-reference-holders';
import { assertPlacementReferences } from '../src/core/params/rv-param-placement-check';

function world() {
  const registry = new NodeRegistry();
  const root = new Object3D(), placement = new Object3D(), target = new Object3D(), owner = new Object3D();
  for (const [node, name] of [[root, 'Document'], [placement, 'Placement'], [target, 'Target'], [owner, 'Owner']] as const) {
    node.name = name; setNodeId(node, name.toLowerCase());
  }
  root.add(placement, owner); placement.add(target);
  setAssetReference(placement, { assetId: 'test' });
  registry.registerDocument(root); registry.registerOccurrence(placement, 'placement');
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  const drive = { node: target };
  registry.register('RetainedTarget', registry.getPathForNode(target)!, drive);
  return { registry, root, placement, target, owner, drive };
}

it('records scalar and array resolutions and keeps previous targets across schema-only edits', () => {
  const w = world();
  const ref = { type: 'ComponentReference', address: 'placement#target', componentType: 'RetainedTarget' };
  const holder = { node: w.owner, Target: ref as unknown, Targets: [ref] as unknown };
  w.registry.register('RetainedHolder', w.registry.getPathForNode(w.owner)!, holder);
  setComponentInstance(w.owner, holder);
  resolveComponentRefs(holder, w.registry);
  expect(holder.Target).toBe(w.drive); expect(holder.Targets).toEqual([w.drive]);
  applySchema(holder, { Target: { type: 'componentRef', default: null }, Targets: { type: 'componentRefArray' } }, { Target: null, Targets: [] });
  resolveComponentRefs(holder, w.registry);
  expect(holder.Target).toBeNull(); expect(holder.Targets).toEqual([]);
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).toThrow('reload the document first.');
  const refs = resolvedReferences.get(holder)!;
  expect(refs.fields.get('Target')?.has(w.drive)).toBe(true);
  expect(refs.fields.get('Targets')?.has(w.drive)).toBe(true);
  // Disposal clears the weak facts and their iterable weak index even if a
  // debugger/test still keeps a strong reference to the retired holder.
  removeComponentInstance(w.owner, holder);
  expect(resolvedReferences.has(holder)).toBe(false);
  expect(resolvedReferenceHolders.has(refs.weak)).toBe(false);
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).not.toThrow();
});

it('replaces facts only at a binding site that actually refreshed its cache', () => {
  const w = world(), holder = {};
  recordResolvedReference(holder, w.registry, w.owner, 'RetainedHolder', { Target: w.drive });
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).toThrow('RetainedHolder.Target');
  recordResolvedReference(holder, w.registry, w.owner, 'RetainedHolder', { Target: null }, true);
  expect(resolvedReferences.get(holder)?.fields.get('Target')?.size).toBe(0);
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).not.toThrow();
  clearResolvedReferences(holder);
});

it('ignores holders recreated inside the switched occurrence and other registries', () => {
  const w = world(), inside = {}, unrelated = {};
  recordResolvedReference(inside, w.registry, w.target, 'RetainedHolder', { Target: w.drive });
  recordResolvedReference(unrelated, new NodeRegistry(), w.owner, 'RetainedHolder', { Target: w.drive });
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).not.toThrow();
  clearResolvedReferences(inside); clearResolvedReferences(unrelated);
});

it('distinguishes a surviving reference node from its recreated root component', () => {
  const w = world(), holder = {};
  recordResolvedReference(holder, w.registry, w.owner, 'RetainedHolder', { Target: w.placement });
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).not.toThrow();
  recordResolvedReference(holder, w.registry, w.owner, 'RetainedHolder', { Target: { node: w.placement } });
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).toThrow('RetainedHolder.Target');
  clearResolvedReferences(holder);
});

it('also protects cached template content on a surviving reference node', () => {
  const w = world(), holder = {};
  recordResolvedReference(holder, w.registry, w.owner, 'RetainedHolder', { Template: w.placement }, false, true);
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).toThrow('RetainedHolder.Template');
  clearResolvedReferences(holder);
});

it('captures batches and array elements without keeping a mutable list or adding holder fields', () => {
  const w = world(), holder = {}, targets = [w.drive];
  recordResolvedReference(holder, w.registry, w.owner, 'RetainedHolder', { Targets: targets, Other: w.drive });
  targets.length = 0;
  expect(Reflect.ownKeys(holder)).toEqual([]);
  expect(resolvedReferences.get(holder)?.fields.get('Targets')?.has(w.drive)).toBe(true);
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).toThrow('RetainedHolder.Targets');
  recordResolvedReference(holder, w.registry, w.owner, 'RetainedHolder', { Targets: targets }, true);
  expect(resolvedReferences.get(holder)?.fields.get('Targets')?.size).toBe(0);
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).toThrow('RetainedHolder.Other');
  recordResolvedReference(holder, w.registry, w.owner, 'RetainedHolder', { Other: [] }, true);
  expect(() => assertPlacementReferences(w.registry, ['#placement'])).not.toThrow();
  clearResolvedReferences(holder);
});

it('defers path normalization and component lookup until lazy admission', () => {
  const w = world(), holder = { node: w.owner };
  w.registry.register('RetainedHolder', w.registry.getPathForNode(w.owner)!, holder);
  const path = w.registry.getPathForNode(w.target)!;
  const getNode = vi.spyOn(w.registry, 'getNode'), getComponents = vi.spyOn(w.registry, 'getComponentsAt');
  try {
    recordResolvedReference(holder, w.registry, w.owner, undefined, { Target: path });
    expect(getNode).not.toHaveBeenCalled(); expect(getComponents).not.toHaveBeenCalled();
    expect(() => assertPlacementReferences(w.registry, ['#placement'])).toThrow('RetainedHolder.Target');
    expect(getNode).toHaveBeenCalledWith(path);
    expect(getComponents).toHaveBeenCalled();
  } finally { getNode.mockRestore(); getComponents.mockRestore(); clearResolvedReferences(holder); }
});
