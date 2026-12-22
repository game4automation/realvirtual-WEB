// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Group, Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { applyOverrideLayers, overrideBaseOf, OVERRIDE_STRENGTH, setAssetReference } from '../src/core/engine/rv-asset-reference';
import { fieldReferenceContext, setFieldReferenceContext } from '../src/core/engine/rv-reference-context';
import { applySchema, resolveComponentRefs } from '../src/core/engine/rv-component-registry';
import { storedReferenceValue } from '../src/core/engine/rv-node-path-rewrite.mjs';
import { storedRefString } from '../src/core/engine/rv-stored-ref-label';
import { referenceTargetForWrite, storedFormFor } from '../src/core/engine/rv-reference-writer';
import { addressedReferenceValue } from '../src/core/engine/rv-reference-live-writer';
import { resolveAxisDrivesFromNode } from '../src/core/engine/rv-ik-path';
import { RVDrive } from '../src/core/engine/rv-drive';
import { carriedRootKeysOf } from '../src/core/engine/rv-bake-registry';
import { identified, robotPlacementFixture } from './helpers/robot-placement-fixture';

const ref = (address: string) => ({ type: 'ComponentReference' as const, address, componentType: 'UnityEngine.Transform' });
const outer = { occurrence: '' };
const inner = { occurrence: 'robot' };

function fixture() {
  const root = new Group(); root.name = 'Cell'; setNodeId(root, 'cell');
  const robot = new Group(); robot.name = 'Robot'; setNodeId(robot, 'robot');
  setAssetReference(robot, { assetId: 'robot' }); root.add(robot);
  const axis = new Object3D(); axis.name = 'Axis'; setNodeId(axis, 'axis'); robot.add(axis);
  const signal = new Object3D(); signal.name = 'Signal'; setNodeId(signal, 'signal'); root.add(signal);
  const local = new Object3D(); local.name = 'Signal'; setNodeId(local, 'signal'); robot.add(local);
  const registry = new NodeRegistry(); registry.registerDocument(root); registry.registerOccurrence(robot, 'robot');
  for (const node of [root, robot, axis, signal, local]) registry.registerNode(NodeRegistry.computeNodePath(node), node);
  axis.userData.realvirtual.Test = { Target: ref('#signal'), Count: 3 };
  const patch = { Test: { Target: ref('#signal') } };
  const apply = () => applyOverrideLayers(axis, [{ strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, patch, context: outer }]);
  return { root, robot, axis, signal, local, registry, patch, apply };
}

describe('reference values inside overrides (node-identity rule 9)', () => {
  it.each(['', 'assembly'])('carried RobotIK Axis override keeps storing occurrence "%s" ahead of content', async occurrence => {
    const w = await robotPlacementFixture(true, true);
    try {
      const robot = w.robots[0], parent = w.registry.rootOfOccurrence(occurrence)!;
      const target = identified('OverrideAxis', 'axis-0', { Drive: {} }); parent.add(target);
      w.registry.registerSubtreeIds(target);
      const path = NodeRegistry.computeNodePath(target); w.registry.registerNode(path, target);
      const drive = new RVDrive(target); w.registry.register('Drive', path, drive);
      expect(carriedRootKeysOf(robot.node)).toContain('RobotIK');
      // CHANGED: the unoverridden carried rig must read its own six axes, even
      // with a colliding id in the containing file. Override precedence itself
      // is an unchanged expectation (node-identity 9), now with a carried rig.
      expect(robot.getAxisDrives()[0].node).toBe(w.registry.getNodeByAddress('axis-0', w.occurrences[0]));
      const patch = { RobotIK: { Axis: [{ type: 'ComponentReference', componentType: 'Drive', address: '#axis-0' }] } };
      applyOverrideLayers(robot.node, [{ strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, patch, context: { occurrence } }]);
      robot.reapplyConfig();
      expect(resolveAxisDrivesFromNode(w.registry, robot.node)).toEqual([drive]);
      expect(robot.getAxisDrives()).toEqual([drive]);
      const instance = robot as unknown as Record<string, unknown>;
      applySchema(instance, { Axis: { type: 'json' } }, robot.node.userData.realvirtual.RobotIK);
      resolveComponentRefs(instance, w.registry, robot.node);
      expect(instance.Axis).toEqual([drive]);
    } finally { w.dispose(); }
  });

  it('reads the storing document while a reader without context keeps its original scope', () => {
    const w = fixture();
    expect(w.registry.storedNode(w.axis, ref('#signal'))).toBe(w.local);
    const before = JSON.stringify(w.patch); w.apply();
    const raw = w.axis.userData.realvirtual.Test.Target;
    expect(w.registry.storedNode(w.axis, raw)).toBe(w.signal);
    const copied = storedReferenceValue(raw)!;
    expect(w.registry.storedNode(w.axis, copied, { context: fieldReferenceContext(w.axis, 'Test', 'Target') })).toBe(w.signal);
    expect(w.registry.storedNode(w.axis, copied)).toBe(w.local);
    expect(w.registry.storedNode(w.axis, raw, { context: inner })).toBe(w.local);
    expect(w.registry.resolveRefInOccurrence('robot', raw)).toMatchObject({ status: 'resolved', node: w.local });
    expect(JSON.stringify(w.patch)).toBe(before);
    expect(Object.keys(raw).sort()).toEqual(['address', 'componentType', 'type']);
    expect(JSON.stringify(w.axis.userData)).not.toMatch(/"context"|"occurrence"/);
  });

  it('applies outer precedence and restores the inner value with its own context after a JSON copy', () => {
    const w = fixture();
    applyOverrideLayers(w.axis, [
      { strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, patch: w.patch, context: outer },
      { strength: OVERRIDE_STRENGTH.INNER_REFERENCE, depth: 1, patch: { Test: { Target: ref('#signal') } }, context: inner },
    ]);
    expect(w.registry.storedNode(w.axis, w.axis.userData.realvirtual.Test.Target)).toBe(w.signal);
    const base = overrideBaseOf(w.axis, 'Test', 'Target')!;
    expect(base.context).toEqual(inner);
    w.axis.userData.realvirtual.Test.Target = base.value;
    setFieldReferenceContext(w.axis, 'Test', 'Target', base.context);
    expect(w.registry.storedNode(w.axis, w.axis.userData.realvirtual.Test.Target)).toBe(w.local);
  });

  it('keeps equal local-address labels in different storing documents distinct', () => {
    const w = fixture();
    const a = storedRefString(w.axis, ref('#signal'), outer)!;
    const b = storedRefString(w.axis, ref('#signal'), inner)!;
    const local = storedRefString(w.axis, ref('#signal'))!;
    expect(new Set([a, b, local]).size).toBe(3);
    expect(w.registry.storedNode(w.axis, local)).toBe(w.local);
    expect(w.registry.storedNode(w.axis, a)).toBe(w.signal);
    expect(w.registry.storedNode(w.axis, b)).toBe(w.local);
  });

  it('passes a storing context through schema JSON copies', () => {
    const w = fixture(); w.apply();
    const instance: Record<string, unknown> = { node: w.axis };
    applySchema(instance, { Target: { type: 'json' } }, w.axis.userData.realvirtual.Test);
    resolveComponentRefs(instance, w.registry, w.robot);
    expect(instance.Target).toBe(w.signal);
  });

  it('keeps a scalar pending in the outer occurrence and retries in that occurrence', () => {
    const w = fixture();
    const loading = new Group(); setNodeId(loading, 'loading'); setAssetReference(loading, { assetId: 'later' });
    w.root.add(loading); w.registry.registerSubtreeIds(loading);
    expect(w.registry.getNodeByAddress('loading')).toBe(loading);
    const value = ref('loading#late');
    applyOverrideLayers(w.axis, [{ strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, context: outer, patch: { Test: { Target: value } } }]);
    let reapplied = 0;
    const instance: Record<string, unknown> = { node: w.axis, Target: value, reapplyConfig: () => reapplied++ };
    resolveComponentRefs(instance, w.registry, w.robot);
    expect(instance.Target).toBeNull(); expect(w.registry.pendingRefCount()).toBe(1);
    const target = new Object3D(); setNodeId(target, 'late'); loading.add(target);
    w.registry.registerOccurrence(loading, 'loading'); w.registry.flushPendingRefs();
    expect(instance.Target).toBe(target); expect(reapplied).toBe(1); expect(w.registry.pendingRefCount()).toBe(0);
  });

  it('DECISION A: a switched-off target has the same pending and final missing verdict with and without context', () => {
    const w = fixture();
    const off = new Group(); setNodeId(off, 'off'); setAssetReference(off, { assetId: 'off', enabled: false });
    w.root.add(off); w.registry.registerSubtreeIds(off);
    expect(w.registry.getNodeByAddress('off')).toBe(off);
    const value = ref('off#target');
    expect(w.registry.resolveRef(w.axis, value, { context: outer })).toEqual(w.registry.resolveRef(w.signal, value));
    expect(w.registry.resolveRef(w.axis, value, { context: outer }).status).toBe('pending');
    expect(w.registry.resolveRef(w.signal, value)).toMatchObject({ status: 'pending', address: 'off#target', blocking: off });
    const drops: string[] = [];
    w.registry.whenResolved(w.axis, value, () => { throw new Error('disabled target resolved'); }, r => drops.push(r), { context: outer });
    w.registry.whenResolved(w.signal, value, () => { throw new Error('disabled target resolved'); }, r => drops.push(r));
    expect(w.registry.settlePendingRefs()).toBe(2); expect(drops).toEqual(['missing', 'missing']);
    expect(w.registry.pendingRefCount()).toBe(0);
  });

  it('writes outer and inside-content targets as addresses and reads them back with the storing context', () => {
    const w = fixture();
    const value = { type: 'ComponentReference', componentType: 'UnityEngine.Transform', path: 'Cell/Signal' };
    const written = addressedReferenceValue(w.registry, w.axis, 'Test', 'Target', value, { storingContext: outer });
    expect(written).toEqual(ref('#signal'));
    const localPath = w.registry.getPathForNode(w.local)!;
    expect(addressedReferenceValue(w.registry, w.axis, 'Test', 'Target', { ...value, path: localPath }, { storingContext: outer })).toEqual(ref('robot#signal'));
    expect(addressedReferenceValue(w.registry, w.axis, 'Test', 'Target', written, { storingContext: outer })).toEqual(written);
    expect(referenceTargetForWrite(w.registry, w.axis, written, { context: outer })).toMatchObject({ status: 'resolved', node: w.signal });
    expect(storedFormFor(w.registry, w.axis, ref('#signal'), { storingContext: outer })).toEqual({ address: 'robot#signal' });
    expect(w.registry.storedNode(w.axis, { address: 'robot#signal' }, { context: outer })).toBe(w.local);
  });

  it('keeps non-reference overrides identical', () => {
    const a = fixture(), b = fixture();
    const patch = { Test: { Count: 7 } };
    applyOverrideLayers(a.axis, [{ strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, patch, context: outer }]);
    applyOverrideLayers(b.axis, [{ strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, patch }]);
    expect(a.axis.userData).toEqual(b.axis.userData);
    expect(a.registry.storedNode(a.axis, a.axis.userData.realvirtual.Test.Target)).toBe(a.local);
  });
});
