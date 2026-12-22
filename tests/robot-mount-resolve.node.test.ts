// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { normalizeRefTypes } from '../src/core/engine/rv-ref-types';
import { loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { describeComponentType } from '../src/core/engine/rv-component-schema-info';
import { resolveRobotOrMount } from '../src/core/engine/rv-robot-mount-resolve';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { RV_CARRIED_ROOT_KEYS_KEY } from '../src/core/engine/rv-carried-root-keys';
import { RV_PLACEMENT_DISABLED_KEY } from '../src/core/engine/rv-authored-keys';
import { setFieldReferenceContext } from '../src/core/engine/rv-reference-context';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { inventoryRetargetReferences, retargetCandidates } from '../src/core/engine/rv-retarget-inventory';
import { mapRobotSwapAddress } from '../src/core/engine/rv-robot-swap-relations';

const ref = (address: string, componentType = 'AssetSocket') => ({ type: 'ComponentReference', address, componentType });
function node(id: string, extras: Record<string, unknown> = {}) {
  const n = new Object3D(); n.name = id; n.userData.realvirtual = extras; setNodeId(n, id); return n;
}
function fixture() {
  const root = node('cell'), mount = node('mount', { AssetSocket: {} }), owner = node('path', { IKPath: {} });
  root.add(mount, owner);
  const registry = new NodeRegistry(); registry.registerDocument(root);
  const register = (n: Object3D) => registry.registerNode(NodeRegistry.computeNodePath(n), n);
  [root, mount, owner].forEach(register);
  const context = { node: owner, component: 'IKPath', field: 'RobotIK' };
  const resolve = (value: unknown = ref('#mount')) => resolveRobotOrMount(registry, value, context);
  const addRobot = (parent: Object3D, id = 'robot') => {
    const n = node(id, { RobotIK: {} }); parent.add(n); registry.registerSubtreeIds(n); register(n);
    const robot = { node: n } as RVRobotIK;
    registry.register('RobotIK', NodeRegistry.computeNodePath(n), robot); return robot;
  };
  const materialize = () => { setAssetReference(mount, { assetId: 'assembly' }); registry.registerOccurrence(mount, 'mount'); };
  return { root, mount, owner, registry, register, resolve, addRobot, materialize };
}

describe('plan-2410 P3 reference metadata', () => {
  it('normalizes strings and unions once without mutating the input', () => {
    expect(normalizeRefTypes('RobotIK')).toEqual(['RobotIK']);
    const types = ['RobotIK', 'AssetSocket', 'RobotIK'];
    expect(normalizeRefTypes(types)).toEqual(['RobotIK', 'AssetSocket']);
    expect(types).toEqual(['RobotIK', 'AssetSocket', 'RobotIK']);
    for (const invalid of [undefined, null, 1, {}, '', ' ', [], ['RobotIK', 1], ['']]) expect(normalizeRefTypes(invalid)).toEqual([]);
  });
  it.each([['MotionGroup', 'Kinematics'], ['IKPath', 'RobotIK'], ['ExternalAxis', 'Robot']])('carries the union through loader and introspection (%s.%s)', (type, field) => {
    expect(loadSchemaFromSpec(type)[field].refType).toEqual(['RobotIK', 'AssetSocket']);
    expect(describeComponentType(type, null)?.fields.find(f => f.name === field)?.refType).toEqual(['RobotIK', 'AssetSocket']);
    expect(loadSchemaFromSpec('RobotIK').Axis.refType).toBe('Drive');
  });
  it('retargets each site against its union, intersecting the constraints of different sites', () => {
    const f = fixture(); f.materialize();
    f.addRobot(f.mount);
    const socket = node('other-socket', { AssetSocket: {} }), plain = node('plain', { Drive: {} });
    f.mount.add(socket, plain); f.registry.registerSubtreeIds(socket); f.registry.registerSubtreeIds(plain);
    f.owner.userData.realvirtual.IKPath.RobotIK = ref('mount#gone');
    const group = inventoryRetargetReferences(f.registry)[0];
    expect(group.sites[0].expectedTypes).toEqual(['RobotIK', 'AssetSocket']);
    expect(retargetCandidates(f.registry, group).map(c => c.nodeId).sort()).toEqual(['other-socket', 'robot']);
    group.sites.push({ ...group.sites[0], id: 'additional-site', expectedTypes: ['Drive'] });
    expect(retargetCandidates(f.registry, group)).toEqual([]);
  });
});

describe('resolveRobotOrMount', () => {
  it('resolves a direct robot and never guesses an unresolved name or wrong type', () => {
    const f = fixture(), robot = f.addRobot(f.root);
    expect(f.resolve(ref('#robot', 'RobotIK'))).toEqual({ state: 'robot', robot });
    expect(f.resolve(ref('#missing', 'RobotIK'))).toEqual({ state: 'missing' });
    expect(f.resolve(ref('#path'))).toEqual({ state: 'missing' });
    expect(f.resolve({ ...ref('#missing'), unresolvedPath: 'robot' })).toEqual({ state: 'missing' });
    expect(f.resolve('robot')).toEqual({ state: 'missing' });
  });
  it('distinguishes an empty mount, loading content, registered content and a failed load', () => {
    const f = fixture(); expect(f.resolve()).toEqual({ state: 'missing' });
    setAssetReference(f.mount, { assetId: 'later' }); expect(f.resolve()).toEqual({ state: 'pending' });
    expect(f.resolve(ref('#mount', 'RobotIK'))).toEqual({ state: 'pending' });
    const placeholder = node('placeholder'); placeholder.userData.__rvMissingPlaceholder = true; f.mount.add(placeholder);
    expect(f.resolve()).toEqual({ state: 'missing' }); f.mount.remove(placeholder);
    f.materialize(); expect(f.resolve()).toEqual({ state: 'missing' });
    expect(f.resolve(ref('#mount', 'RobotIK'))).toEqual({ state: 'missing' });
    const robot = f.addRobot(f.mount); expect(f.resolve()).toEqual({ state: 'robot', robot });
    f.addRobot(f.mount, 'second'); expect(f.resolve()).toEqual({ state: 'ambiguous', count: 2 });
  });
  it('finds the carried content root but never treats an authored socket robot as its content', () => {
    const f = fixture(); f.materialize();
    const robot = { node: f.mount } as RVRobotIK;
    f.mount.userData.realvirtual.RobotIK = {};
    f.registry.register('RobotIK', NodeRegistry.computeNodePath(f.mount), robot);
    expect(f.resolve()).toEqual({ state: 'missing' });
    f.mount.userData[RV_CARRIED_ROOT_KEYS_KEY] = ['RobotIK'];
    expect(f.resolve()).toEqual({ state: 'robot', robot });
    expect(f.resolve(ref('#mount', 'RobotIK'))).toEqual({ state: 'robot', robot });
  });
  it('waits for nested content before deciding uniqueness and keeps equal ids in other occurrences separate', () => {
    const f = fixture(); f.materialize();
    const nested = node('nested', { AssetReference: { assetId: 'inner' } }); f.mount.add(nested); f.registry.registerSubtreeIds(nested);
    expect(f.resolve()).toEqual({ state: 'pending' });
    f.registry.registerOccurrence(nested, 'mount/nested'); const robot = f.addRobot(nested);
    f.addRobot(f.root, 'robot');
    expect(f.resolve()).toEqual({ state: 'robot', robot });
    const late = node('late', { AssetReference: { assetId: 'later' } }); f.mount.add(late); f.registry.registerSubtreeIds(late);
    expect(f.resolve()).toEqual({ state: 'pending' });
    f.registry.registerOccurrence(late, 'mount/late'); f.addRobot(late);
    expect(f.resolve()).toEqual({ state: 'ambiguous', count: 2 });
  });
  it('reports authored and effective disabled states, including a reference into disabled content', () => {
    const f = fixture(); setAssetReference(f.mount, { assetId: 'robot', enabled: false });
    expect(f.resolve()).toEqual({ state: 'disabled' });
    expect(f.resolve(ref('mount#robot', 'RobotIK'))).toEqual({ state: 'disabled' });
    setAssetReference(f.mount, { assetId: 'robot' }); f.mount.userData[RV_PLACEMENT_DISABLED_KEY] = true;
    expect(f.resolve()).toEqual({ state: 'disabled' }); delete f.mount.userData[RV_PLACEMENT_DISABLED_KEY];
    expect(f.resolve()).toEqual({ state: 'pending' });
  });
  it('reads an override in its storing occurrence without changing the relation', () => {
    const f = fixture(); f.materialize(); const robot = f.addRobot(f.mount);
    const holder = node('holder', { AssetReference: { assetId: 'cell' } }); f.root.add(holder); f.registry.registerSubtreeIds(holder);
    f.root.remove(f.owner); holder.add(f.owner); f.registry.unregisterNodeId(f.owner); f.registry.registerOccurrence(holder, 'holder');
    f.owner.userData.realvirtual.IKPath.RobotIK = ref('#mount');
    setFieldReferenceContext(f.owner, 'IKPath', 'RobotIK', { occurrence: '' });
    const raw = f.owner.userData.realvirtual.IKPath.RobotIK, before = JSON.stringify(raw);
    expect(f.resolve(raw)).toEqual({ state: 'robot', robot }); expect(JSON.stringify(raw)).toBe(before);
  });
  it('P2 leaves the mount address alone while rewriting the direct robot address', () => {
    const roles = { occurrence: 'mount', addresses: new Map([['mount#A', 'mount#B']]), components: new Map() };
    expect(mapRobotSwapAddress('#mount', roles)).toBe('#mount');
    expect(mapRobotSwapAddress('mount#A', roles)).toBe('mount#B');
  });
});
