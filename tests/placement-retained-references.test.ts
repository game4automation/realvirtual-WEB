// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { placementCommandFixture, type PlacementCommandFixture } from './helpers/placement-command-fixture';
import { addPlacementReferenceHolder, addPlacementReferenceTarget, unsupportedPlacementReferences } from './helpers/placement-reference-cases';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVChain } from '../src/core/engine/rv-chain';
import { RVDriveTo, RVWaitForSensor } from '../src/core/engine/rv-logic-step';
import { straightSpline } from './chain-fixture';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { assertPlacementReferences } from '../src/core/params/rv-param-placement-check';

let w: PlacementCommandFixture | undefined;
afterEach(() => { w?.dispose(); w = undefined; vi.restoreAllMocks(); resetProblemsForTests(); });
const allCases = unsupportedPlacementReferences.filter(c => ['Chain', 'LogicStep_DriveTo', 'LogicStep_WaitForSensor', 'IKPath'].includes(c.component));
// Since plan-2520 Phase 4 (32eb27569) IKPath resolves StartNextPath on scene load AND
// again on a field edit (inspector-editors 6): it holds its target like a retained case,
// but an edit releases it at once. It is therefore neither "retained until reload" nor
// "no late-bound cache"; it has its own live-rebind case below, for both bindings.
const cases = allCases.filter(c => c.component !== 'IKPath');
const liveCases = allCases.filter(c => c.component === 'IKPath');
const cacheCases = allCases.filter(c => c.component === 'Chain');

async function fixture(c: typeof allCases[number], createAfterPlacements = false) {
  let fields: Record<string, unknown> = {};
  w = await placementCommandFixture({ asset: addPlacementReferenceTarget, document: doc => {
    addPlacementReferenceHolder(doc, c);
    const other = new Object3D(); other.name = 'Other'; setNodeId(other, 'other');
    other.userData.realvirtual = { ...other.userData.realvirtual,
      Drive: { Direction: 'LinearX' }, Sensor: { UseRaycast: false }, IKPath: {} };
    doc.add(other);
    if (c.component === 'Chain') {
      const holder = doc.getObjectByName('Holder')!;
      const element = new Mesh(new BoxGeometry(.1, .1, .1), new MeshStandardMaterial());
      element.name = 'Element'; setNodeId(element, 'element');
      element.userData.realvirtual = { ...element.userData.realvirtual, ChainElement: {} };
      holder.add(element);
      Object.assign(holder.userData.realvirtual.Chain, { Spline: straightSpline(), NumberOfElements: 1,
        ChainElement: { type: 'ComponentReference', address: '#element', componentType: 'realvirtual.ChainElement' } });
    }
    const holder = doc.getObjectByName('Holder')!;
    fields = structuredClone(holder.userData.realvirtual[c.component]);
    if (createAfterPlacements) delete holder.userData.realvirtual[c.component];
  } });
  const viewer = w.viewer, registry = viewer.registry!;
  const holderId = createAfterPlacements ? 'late-holder' : 'holder';
  if (createAfterPlacements) {
    const parentPath = registry.getPathForNode(w.node('holder')!.parent!)!;
    // The real addNode executor constructs and initialises the holder after
    // its target exists. No manual init or late-binding behaviour is added.
    await w.document.applyOp({ id: 'add-holder', ts: 0, schemaV: 1, kind: 'addNode',
      nodePath: `${parentPath}/LateHolder`, idMap: { node: holderId }, spec: {
        parentPath, name: 'LateHolder', position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
        components: { [c.component]: fields },
      } });
  }
  const holder = w.node(holderId)!;
  const path = registry.getPathForNode(holder)!;
  const oldTarget = registry.componentOn(w.node('target', 'p')!, c.component === 'LogicStep_WaitForSensor' ? 'Sensor' : c.component === 'IKPath' ? 'IKPath' : 'Drive');
  expect(oldTarget).toBeTruthy();
  const runtime = c.component.startsWith('LogicStep_') ? viewer.logicEngine!.stepByPath.get(path)!
    : registry.getByPath(c.component, path)!;
  const cachedTarget = () => c.component === 'Chain' ? (runtime as unknown as { _drive: unknown })._drive
    : c.component === 'IKPath' ? (runtime as RVIKPath).nextPath
    : runtime instanceof RVDriveTo ? runtime.drive : (runtime as RVWaitForSensor).sensor;
  if (c.component === 'Chain') expect((runtime as RVChain).elements).toHaveLength(1);
  return { w, viewer, registry, holder, holderId, path, oldTarget, runtime, cachedTarget };
}

it.each(cases.flatMap(c => ['clear', 're-point'].map(edit => ({ ...c, edit,
  binding: c.component.startsWith('LogicStep_') ? 'scene load' : 'later node construction' }))))(
  '$component.$field retains its live target after $edit and refuses switching until document reload ($binding)', async c => {
    const { w, viewer, registry, holder, holderId, path, oldTarget, runtime, cachedTarget } =
      await fixture(c, c.binding === 'later node construction');
    const disposeTarget = vi.spyOn(oldTarget as { dispose(): void }, 'dispose');
    expect(cachedTarget()).toBe(oldTarget);
    const prev = holder.userData.realvirtual[c.component][c.field];
    const value = c.edit === 'clear' ? null : { ...prev, address: '#other' };
    // The ordinary document writer also re-applies schema/LogicStep fields.
    await w.document.applyOp({ id: 'change-reference', ts: 1, schemaV: 1, kind: 'setField',
      nodePath: path, componentType: c.component, fieldName: c.field, prev, value });
    expect(holder.userData.realvirtual[c.component][c.field]).toEqual(value);
    expect(cachedTarget()).toBe(oldTarget);
    const placement = w.node()!, instance = viewer.placements.instanceOf(placement);
    const disable = vi.spyOn(viewer.placements, 'disablePlacement');
    const structural = vi.spyOn(viewer, 'structuralEdit');
    const beforeOps = w.document.opCount, beforeCounts = w.counts();
    const refused = await w.run(false);
    expect(refused).toMatchObject({ ok: false, details: { kind: 'placement-has-external-references' },
      reason: expect.stringContaining(`${c.component}.${c.field}`) });
    if (refused.ok) throw new Error('Expected retained-reference refusal');
    expect(refused.reason).toContain('save your changes and reload the document first.');
    expect(refused.reason).not.toContain('reset the simulation');
    expect(refused.reason).not.toContain('Remove or re-point');
    expect(viewer.placements.instanceOf(placement)).toBe(instance);
    expect(disable).not.toHaveBeenCalled(); expect(structural).not.toHaveBeenCalled();
    expect(disposeTarget).not.toHaveBeenCalled();
    expect(w.document.opCount).toBe(beforeOps); expect(w.counts()).toEqual(beforeCounts);
    // Reset is deliberately insufficient: it retains the same holders/bindings.
    viewer.resetSimulation();
    expect(cachedTarget()).toBe(oldTarget);
    expect(() => assertPlacementReferences(registry, ['#p'])).toThrow('reload the document first.');
    // Persist the authored edit before performing the recovery the message names.
    expect(await w.scene.save()).toBe('saved');
    await w.scene.openDocument(w.project.documents()[0].id, { updateUrl: false, modeDecidedByCaller: true });
    await viewer.whenSceneReady();
    const freshHolder = w.node(holderId)!;
    expect(freshHolder).not.toBe(holder);
    // Existing nodes use RFC 7396 deletion. materialise folds an added node's
    // overlay into its spec with Object.assign, so that route persists null.
    if (c.edit === 'clear' && c.binding === 'later node construction') {
      expect(freshHolder.userData.realvirtual[c.component][c.field]).toBeNull();
      expect(freshHolder.userData.realvirtual[c.component][c.field]).not.toEqual(prev);
    } else if (c.edit === 'clear') expect(Object.hasOwn(freshHolder.userData.realvirtual[c.component], c.field)).toBe(false);
    else expect(freshHolder.userData.realvirtual[c.component][c.field]).toEqual(value);
    const freshPath = viewer.registry!.getPathForNode(freshHolder)!;
    const freshRuntime = c.component.startsWith('LogicStep_') ? viewer.logicEngine!.stepByPath.get(freshPath)
      : viewer.registry!.getByPath(c.component, freshPath);
    expect(freshRuntime).not.toBe(runtime);
    expect(await w.run(false)).toMatchObject({ ok: true });
    expect(viewer.placements.instanceOf(w.node()!)).toBeNull();
  },
);

it.each(liveCases.flatMap(c => ['scene load', 'later node construction'].flatMap(binding =>
  ['clear', 're-point'].map(edit => ({ ...c, edit, binding })))))(
  '$component.$field re-binds live on a reference edit and then admits switching ($edit, $binding)', async c => {
    const { w, viewer, registry, holder, path, oldTarget, runtime, cachedTarget } =
      await fixture(c, c.binding === 'later node construction');
    expect(cachedTarget()).toBe(oldTarget);
    // Before the edit the live target lies inside the placement: switching is refused.
    const placement = w.node()!, instance = viewer.placements.instanceOf(placement);
    const beforeOps = w.document.opCount, beforeCounts = w.counts();
    expect(await w.run(false)).toMatchObject({ ok: false, details: { kind: 'placement-has-external-references' },
      reason: expect.stringContaining(`${c.component}.${c.field}`) });
    expect(viewer.placements.instanceOf(placement)).toBe(instance);
    expect(w.document.opCount).toBe(beforeOps); expect(w.counts()).toEqual(beforeCounts);
    const prev = holder.userData.realvirtual[c.component][c.field];
    const value = c.edit === 'clear' ? null : { ...prev, address: '#other' };
    await w.document.applyOp({ id: 'change-reference', ts: 1, schemaV: 1, kind: 'setField',
      nodePath: path, componentType: c.component, fieldName: c.field, prev, value });
    expect(holder.userData.realvirtual[c.component][c.field]).toEqual(value);
    // The edit re-resolves the live target: nothing inside the placement is held any more.
    expect(cachedTarget()).toBe(c.edit === 'clear' ? null : registry.componentOn(w.node('other')!, 'IKPath'));
    expect(cachedTarget()).not.toBe(oldTarget);
    expect(() => assertPlacementReferences(registry, ['#p'])).not.toThrow();
    expect(await w.run(false)).toMatchObject({ ok: true });
    expect(viewer.placements.instanceOf(placement)).toBeNull();
    expect(viewer.registry!.getByPath(c.component, path)).toBe(runtime);
  },
);

it.each(cacheCases.flatMap(c => ['clear', 're-point'].map(edit => ({ ...c, edit,
  recovery: c.component === 'Chain' && edit === 'clear' ? 'save and reload' : 'reference edit' }))))(
  '$component.$field has no late-bound cache on scene load and admits switching after $edit with $recovery', async c => {
    const { w, viewer, registry, holder, path, oldTarget, runtime, cachedTarget } = await fixture(c);
    // These caches initialise before placements exist. Late delivery can set
    // Chain.ConnectedDrive, but does not populate Chain._drive; IKPath resolves
    // StartNextPath on scene load and on a field edit (live-rebind case above).
    expect(cachedTarget()).toBeNull();
    if (c.component === 'Chain') expect((runtime as RVChain).ConnectedDrive).toBe(oldTarget);
    const placement = w.node()!, instance = viewer.placements.instanceOf(placement);
    const disable = vi.spyOn(viewer.placements, 'disablePlacement');
    const structural = vi.spyOn(viewer, 'structuralEdit');
    const disposeTarget = vi.spyOn(oldTarget as { dispose(): void }, 'dispose');
    const beforeOps = w.document.opCount, beforeCounts = w.counts();
    expect(await w.run(false)).toMatchObject({ ok: false, details: { kind: 'placement-has-external-references' },
      reason: expect.stringContaining(`${c.component}.${c.field}`) });
    expect(viewer.placements.instanceOf(placement)).toBe(instance);
    expect(disable).not.toHaveBeenCalled(); expect(structural).not.toHaveBeenCalled();
    expect(disposeTarget).not.toHaveBeenCalled();
    expect(w.document.opCount).toBe(beforeOps); expect(w.counts()).toEqual(beforeCounts);
    const prev = holder.userData.realvirtual[c.component][c.field];
    const value = c.edit === 'clear' ? null : { ...prev, address: '#other' };
    await w.document.applyOp({ id: 'change-reference', ts: 1, schemaV: 1, kind: 'setField',
      nodePath: path, componentType: c.component, fieldName: c.field, prev, value });
    expect(holder.userData.realvirtual[c.component][c.field]).toEqual(value);
    expect(cachedTarget()).toBeNull();
    if (c.component === 'Chain') expect((runtime as RVChain).ConnectedDrive).toBe(c.edit === 'clear' ? oldTarget
      : registry.componentOn(w.node('other')!, 'Drive'));
    if (c.recovery === 'save and reload') {
      // applySchema leaves a null componentRef as-is, even though _drive is
      // empty. The public property is still read by generic command readback.
      expect(() => assertPlacementReferences(registry, ['#p'])).toThrow('reload the document first.');
      const ops = w.document.opCount, counts = w.counts();
      expect(await w.run(false)).toMatchObject({ ok: false, details: { kind: 'placement-has-external-references' },
        reason: expect.stringContaining('save your changes and reload the document first.') });
      expect(viewer.placements.instanceOf(placement)).toBe(instance);
      expect(disable).not.toHaveBeenCalled(); expect(structural).not.toHaveBeenCalled();
      expect(disposeTarget).not.toHaveBeenCalled();
      expect(w.document.opCount).toBe(ops); expect(w.counts()).toEqual(counts);
      viewer.resetSimulation();
      expect(cachedTarget()).toBeNull(); expect((runtime as RVChain).ConnectedDrive).toBe(oldTarget);
      expect(() => assertPlacementReferences(registry, ['#p'])).toThrow('reload the document first.');
      expect(await w.scene.save()).toBe('saved');
      await w.scene.openDocument(w.project.documents()[0].id, { updateUrl: false, modeDecidedByCaller: true });
      await viewer.whenSceneReady();
      expect(disposeTarget).toHaveBeenCalled();
      const freshHolder = w.node('holder')!;
      expect(freshHolder).not.toBe(holder);
      expect(Object.hasOwn(freshHolder.userData.realvirtual.Chain, 'ConnectedDrive')).toBe(false);
      const freshRuntime = viewer.registry!.componentOn<RVChain>(freshHolder, 'Chain')!;
      expect(freshRuntime).not.toBe(runtime);
      expect(freshRuntime.ConnectedDrive).toBeNull();
      expect((freshRuntime as unknown as { _drive: unknown })._drive).toBeNull();
      expect(() => assertPlacementReferences(viewer.registry!, ['#p'])).not.toThrow();
      expect(await w.run(false)).toMatchObject({ ok: true });
      expect(viewer.placements.instanceOf(w.node()!)).toBeNull();
      expect(await w.run(true)).toMatchObject({ ok: true });
      const freshTarget = viewer.registry!.componentOn(w.node('target', 'p')!, 'Drive');
      expect(freshTarget).toBeTruthy(); expect(freshTarget).not.toBe(oldTarget);
      expect(viewer.registry!.componentOn(freshHolder, 'Chain')).toBe(freshRuntime);
      expect(freshRuntime.ConnectedDrive).toBeNull();
      expect((freshRuntime as unknown as { _drive: unknown })._drive).toBeNull();
      return;
    }
    expect(() => assertPlacementReferences(registry, ['#p'])).not.toThrow();
    expect(await w.run(false)).toMatchObject({ ok: true });
    expect(viewer.placements.instanceOf(placement)).toBeNull();
    expect(disposeTarget).toHaveBeenCalled();
    expect(viewer.registry!.getByPath(c.component, path)).toBe(runtime);
    expect(cachedTarget()).toBeNull();
    expect(await w.run(true)).toMatchObject({ ok: true });
    const freshTarget = registry.componentOn(w.node('target', 'p')!, 'Drive');
    expect(freshTarget).toBeTruthy(); expect(freshTarget).not.toBe(oldTarget);
    expect(viewer.registry!.getByPath(c.component, path)).toBe(runtime);
    expect(cachedTarget()).toBeNull();
  },
);
