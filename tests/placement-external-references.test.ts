// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { placementCommandFixture, type PlacementCommandFixture } from './helpers/placement-command-fixture';
import { addPlacementReferenceHolder, addPlacementReferenceTarget, unsupportedPlacementReferences } from './helpers/placement-reference-cases';
import { createVariantsRuntime, type VariantsRuntime } from '../src/plugins/variants/variants-runtime';
import { applyPlacementEnabledEdit } from '../src/core/hmi/placement-enabled-command-impl';
import type { SetFieldOp } from '../src/core/hmi/scene/rv-scene-edits';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import '../src/behaviors/Source';
import '../src/behaviors/Sink';
import { referenceNode, INNER_URL } from './helpers/nested-placement-fixture';
import { sceneNodeMaterialFlows } from '../src/core/material-flow/scene-flow-discovery';
import { setAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { clearResolvedReferences, recordResolvedReference, resolvedReferences } from '../src/core/engine/rv-resolved-reference-holders';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { assertPlacementReferences, registerPlacementReferenceVeto } from '../src/core/params/rv-param-placement-check';

let w: PlacementCommandFixture | undefined, runtime: VariantsRuntime | undefined;
afterEach(() => { runtime?.dispose(); runtime = undefined; w?.dispose(); w = undefined; vi.restoreAllMocks(); resetProblemsForTests(); });
const kind = 'placement-has-external-references';

it.each(['authored', 'retained', 'veto'] as const)(
  'ignores a path-only %s holder inside content whose occurrence registration failed', inventory => {
    const registry = new NodeRegistry(), document = new Object3D(); document.name = 'Layout';
    const placement = referenceNode('P', 'p', INNER_URL, true, [0, 0, 0]); document.add(placement);
    registry.registerDocument(document);
    registry.registerScopeNames(document, ['Layout']);
    // Materialisation added and path-registered the content, but registerOccurrence
    // returned zero, leaving the authored ids outside the occurrence index.
    const holder = new Object3D(), target = new Object3D();
    holder.name = 'Holder'; target.name = 'Target';
    setNodeId(holder, 'holder'); setNodeId(target, 'target');
    placement.add(holder, target);
    document.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
    const retained = {};
    if (inventory === 'authored') holder.userData.realvirtual.Source = {
      ThisObjectAsMU: { type: 'ComponentReference', path: 'Layout/P/Target', componentType: '' },
    };
    if (inventory === 'retained') recordResolvedReference(retained, registry, holder, 'Source', { ThisObjectAsMU: target }, false, true);
    const off = inventory === 'veto' ? registerPlacementReferenceVeto(() => [
      { holder, component: 'Source', field: 'ThisObjectAsMU' },
    ]) : () => undefined;
    try {
      expect(registry.getAddressForNode(holder)).toBeNull();
      expect(registry.getPathForNode(holder)).toBe('P/Holder');
      expect(() => assertPlacementReferences(registry, ['#p'])).not.toThrow();
      // The same unindexed holder outside the switched subtree still blocks it.
      registry.unregisterNode(registry.getPathForNode(holder)!, holder);
      document.add(holder);
      registry.registerNode(NodeRegistry.computeNodePath(holder), holder);
      expect(() => assertPlacementReferences(registry, ['#p'])).toThrow('Source.ThisObjectAsMU');
    } finally { off(); clearResolvedReferences(retained); }
  },
);

it.each(['authored', 'retained', 'veto'] as const)(
  'refuses a document-addressed %s holder reparented beneath placement content without changing it', async inventory => {
    w = await placementCommandFixture({ asset: addPlacementReferenceTarget, document: doc => {
      addPlacementReferenceHolder(doc, unsupportedPlacementReferences[3]);
      if (inventory !== 'authored') delete doc.getObjectByName('Holder')!.userData.realvirtual.Grip.PickAlignWithObject;
    } });
    const registry = w.viewer.registry!, placement = w.node()!, holder = w.node('holder')!, target = w.node('target', 'p')!;
    const path = registry.getPathForNode(holder)!;
    const component = registry.getByPath<{ dispose(): void }>('Grip', path)!;
    expect(component).toBeTruthy();
    // Exercise each inventory independently of references cached during load.
    clearResolvedReferences(component);
    if (inventory === 'retained') recordResolvedReference(component, registry, holder, 'Grip', { PickAlignWithObject: target }, true);
    const off = inventory === 'veto' ? registerPlacementReferenceVeto(() => [
      { holder, component: 'Grip', field: 'PickAlignWithObject' },
    ]) : () => undefined;
    try {
      expect(path).toBe('AuxScene/Layout/Holder');
      expect(registry.getAddressForNode(holder)).toBe('#holder');
      // Runtime parenting changes the scene hierarchy, not the document identity.
      target.add(holder);
      const extras = structuredClone(holder.userData.realvirtual);
      const instance = w.viewer.placements.instanceOf(placement);
      const disable = vi.spyOn(w.viewer.placements, 'disablePlacement');
      const structural = vi.spyOn(w.viewer, 'structuralEdit');
      const dispose = vi.spyOn(component, 'dispose');
      expect(await w.run(false)).toMatchObject({ ok: false, details: { kind },
        reason: expect.stringContaining('#holder Grip.PickAlignWithObject') });
      expect(holder.parent).toBe(target);
      expect(target.children).toContain(holder);
      expect(holder.userData.realvirtual).toEqual(extras);
      expect(registry.getNodeByAddress('holder')).toBe(holder);
      expect(registry.getAddressForNode(holder)).toBe('#holder');
      expect(registry.getPathForNode(holder)).toBe(path);
      expect(registry.getNode(path)).toBe(holder);
      expect(registry.getByPath('Grip', path)).toBe(component);
      expect(w.viewer.placements.instanceOf(placement)).toBe(instance);
      expect(disable).not.toHaveBeenCalled(); expect(structural).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
    } finally { off(); clearResolvedReferences(component); }
  },
);

describe.each(unsupportedPlacementReferences)('$component.$field external placement reference', c => {
  it.each([true, false])('refuses a switch from base enabled=%s through both commands and variants without teardown or reset', async base => {
    w = await placementCommandFixture({ base, asset: addPlacementReferenceTarget,
      document: doc => addPlacementReferenceHolder(doc, c) });
    const node = w.node()!, instance = w.viewer.placements.instanceOf(node);
    const extras = structuredClone(node.userData.realvirtual);
    const disable = vi.spyOn(w.viewer.placements, 'disablePlacement');
    const enable = vi.spyOn(w.viewer.placements, 'enablePlacement');
    const structural = vi.spyOn(w.viewer, 'structuralEdit');
    let commandReason: string | undefined;
    for (const origin of ['ui', 'mcp'] as const) {
      const result = await w.run(!base, origin);
      expect(result).toMatchObject({ ok: false, details: { kind },
        reason: expect.stringContaining(`${c.component}.${c.field}`) });
      if (!result.ok) commandReason = result.reason;
    }
    runtime = createVariantsRuntime({ viewer: () => w!.viewer, documentLoadId: () => 'refusal-document' });
    await runtime.bindDocument({ userData: {} }, { applyActive: false });
    const created = runtime.create('Switch');
    if (!('id' in created) || !created.id) throw new Error('No test variant');
    expect(await runtime.store.set(created.id, { address: '#p', component: 'AssetReference', field: 'enabled' }, !base)).toMatchObject({ ok: true });
    const opsBefore = w.document.opCount;
    const activated = await runtime.activate(created.id);
    expect(activated).toMatchObject({ ok: false, error: kind, detail: commandReason });
    expect(commandReason).toContain("Cannot switch 'P' on or off:");
    expect(commandReason).toContain('Switching a placement that other parts of the model refer to is not supported yet.');
    expect(commandReason).not.toContain('Remove or re-point');
    expect(commandReason).not.toContain('running model still uses it');
    expect(runtime.store.block.active).toBeNull();
    expect(w.viewer.placements.instanceOf(node)).toBe(instance);
    expect(node.userData.realvirtual).toEqual(extras);
    expect(disable).not.toHaveBeenCalled(); expect(enable).not.toHaveBeenCalled();
    expect(structural).not.toHaveBeenCalled();
    expect(w.document.opCount).toBe(opsBefore); expect(opsBefore).toBe(0);
    expect(w.document.canUndo()).toBe(false);
    expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
  });
});

it('lists an authored and recorded Grip reference exactly once', async () => {
  w = await placementCommandFixture({ asset: addPlacementReferenceTarget, document: doc => {
    addPlacementReferenceHolder(doc, unsupportedPlacementReferences[3]);
  } });
  const holder = w.node('holder')!, registry = w.viewer.registry!;
  const grip = registry.getByPath<object>('Grip', registry.getPathForNode(holder)!)!;
  expect(grip).toBeTruthy();
  // Arrange the overlapping inventories after the placement target exists;
  // scene-load Grip init can precede placement materialisation.
  recordResolvedReference(grip, registry, holder, 'Grip', { PickAlignWithObject: w.node('target', 'p') }, true);
  expect(holder.userData.realvirtual.Grip.PickAlignWithObject).toEqual({ address: 'p#target' });
  expect(resolvedReferences.get(grip)?.fields.get('PickAlignWithObject')?.has(w.node('target', 'p'))).toBe(true);
  const result = await w.run(false);
  expect(result).toMatchObject({ ok: false, details: { kind } });
  if (result.ok) throw new Error('The external reference must refuse the switch');
  expect(result.reason).toContain('1 component(s) outside it still refer to it (#holder Grip.PickAlignWithObject).');
  expect(result.reason?.match(/#holder Grip\.PickAlignWithObject/g)).toHaveLength(1);
  expect(result.reason).not.toContain('Grip.PickAlignWithObject.path');
  expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
});

it.each([false, true])('the shared forward/inverse executor refuses an external reference (inverse=%s)', async inverse => {
  w = await placementCommandFixture({ base: inverse,
    asset: addPlacementReferenceTarget,
    document: doc => addPlacementReferenceHolder(doc, unsupportedPlacementReferences[0]) });
  const op: SetFieldOp = { id: 'blocked-switch', ts: 1, schemaV: 1, kind: 'setField',
    componentType: 'AssetReference', fieldName: 'enabled', value: true, prev: false,
    nodePath: w.viewer.registry!.getPathForNode(w.node()!)!, placementEnabledAddress: '#p' };
  await expect(applyPlacementEnabledEdit(w.viewer, op, inverse)).rejects.toMatchObject({ details: { kind } });
  expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
});

it.each([true, false])('also refuses references to a reference node\'s recreated components (base=%s)', async base => {
  w = await placementCommandFixture({ base, document: doc => {
    addPlacementReferenceHolder(doc, unsupportedPlacementReferences[1]);
    doc.getObjectByName('Holder')!.userData.realvirtual.LogicStep_WaitForSensor.Sensor.address = '#p';
  } });
  expect(await w.run(!base)).toMatchObject({ ok: false, details: { kind } });
  expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
});

it('failed undo and redo preserve their history entry and recover after the unsupported reference is removed', async () => {
  w = await placementCommandFixture({ asset: addPlacementReferenceTarget });
  const holder = w.node('consumer')!.userData.realvirtual.Grip;
  expect(await w.run(false)).toMatchObject({ ok: true });
  holder.PickAlignWithObject = { address: 'p#target' };
  await expect(w.document.undo()).rejects.toMatchObject({ details: { kind } });
  expect(w.document.opCount).toBe(1); expect(w.document.canUndo()).toBe(true);
  expect(w.viewer.placements.instanceOf(w.node()!)).toBeNull();
  expect(w.counts()).toEqual({ resets: 1, bounds: 1 });
  delete holder.PickAlignWithObject;
  await w.document.undo();
  const instance = w.viewer.placements.instanceOf(w.node()!);
  holder.PickAlignWithObject = { address: 'p#target' };
  await expect(w.document.redo()).rejects.toMatchObject({ details: { kind } });
  expect(w.document.opCount).toBe(0); expect(w.document.canRedo()).toBe(true);
  expect(w.viewer.placements.instanceOf(w.node()!)).toBe(instance);
  expect(w.counts()).toEqual({ resets: 2, bounds: 2 });
  delete holder.PickAlignWithObject;
  await w.document.redo();
  expect(w.document.opCount).toBe(1); expect(w.viewer.placements.instanceOf(w.node()!)).toBeNull();
  expect(w.counts()).toEqual({ resets: 3, bounds: 3 });
});

it.each([true, false])('refuses declared legacy paths into an occurrence even while it is off (base=%s)', async base => {
  w = await placementCommandFixture({ base, asset: addPlacementReferenceTarget, document: doc => {
    doc.getObjectByName('Grip')!.userData.realvirtual.Grip.PickAlignWithObject = 'Layout/P/Target';
  } });
  expect(await w.run(!base)).toMatchObject({ ok: false, details: { kind } });
  expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
});

it('checks virtual override holders in an off occurrence using the writing document scope', async () => {
  w = await placementCommandFixture({ asset: addPlacementReferenceTarget, document: doc => {
    const q = referenceNode('Q', 'q', INNER_URL, true, [3, 0, 0]);
    q.userData.realvirtual.AssetReference.enabled = false;
    setAssetOverrides(q, { byAddress: { '#holder': { Source: { Destination: { address: 'p#target' } } } } });
    doc.add(q);
  } });
  expect(await w.run(false)).toMatchObject({ ok: false, details: { kind }, reason: expect.stringContaining('q#holder Source.Destination') });
  expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
});

it('an unchanged ON assignment remains an outside holder when a different occurrence switches', async () => {
  w = await placementCommandFixture({ asset: addPlacementReferenceTarget, document: (doc, p) => {
    const q = referenceNode('Q', 'q', INNER_URL, true, [3, 0, 0]); doc.add(q);
    p.userData.realvirtual.Source = { Destination: { address: 'q#target' } };
  } });
  runtime = createVariantsRuntime({ viewer: () => w!.viewer, documentLoadId: () => 'unchanged-holder' });
  await runtime.bindDocument({ userData: {} }, { applyActive: false });
  const created = runtime.create('Q off');
  if (!('id' in created) || !created.id) throw new Error('No test variant');
  for (const [address, value] of [['#p', true], ['#q', false]] as const) {
    expect(await runtime.store.set(created.id, { address, component: 'AssetReference', field: 'enabled' }, value)).toMatchObject({ ok: true });
  }
  expect(await runtime.activate(created.id)).toMatchObject({ ok: false, error: kind });
  expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
});

it('a DES line with Connections between retained station roots can switch off/on', async () => {
  w = await placementCommandFixture({ document: (doc, p) => {
    p.userData.realvirtual.Source = { Interval: 10 };
    const q = referenceNode('Q', 'q', INNER_URL, true, [3, 0, 0]);
    q.userData.realvirtual.Sink = {};
    doc.add(q);
    doc.userData.realvirtual = { ...doc.userData.realvirtual, Connections: { connections: [
      { id: 'line', source: 'Layout/P', target: 'Layout/Q', type: 'MaterialFlow' },
    ] } };
    // This case has no consumer holding a component from the switched content.
    delete doc.getObjectByName('Grip')!.userData.realvirtual.Grip.PartToGrip;
  } });
  const p = w.node()!, q = w.node('q')!, other = w.viewer.placements.instanceOf(q);
  expect(sceneNodeMaterialFlows(p).map(d => d.type)).toContain('Source');
  expect(await w.run(false)).toMatchObject({ ok: true });
  expect(sceneNodeMaterialFlows(p)).toEqual([]);
  expect(w.viewer.placements.instanceOf(q)).toBe(other);
  expect(await w.run(true)).toMatchObject({ ok: true });
  expect(sceneNodeMaterialFlows(p).map(d => d.type)).toContain('Source');
  expect(w.counts()).toEqual({ resets: 2, bounds: 2 });
  expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
});
