// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RVViewer } from '../src/core/rv-viewer';
import type { PlantParameterContext } from '../src/core/fleet/define-plant-plugin';
import { YardPlanning } from '../src/plugins/models/PalletYard/yard-planning';
import { composeYard, defaultVehiclesFor, maxVehiclesFor } from '../src/plugins/models/PalletYard/yard-compose';
import { registerPalletYardSchema, YARD_STRUCTURAL_FIELDS } from '../src/plugins/models/PalletYard/yard-schema';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { componentFieldRefusal, registerFieldCandidateCheck } from '../src/core/engine/rv-component-registry';
import { paramValidatorOf, registerParamValidator } from '../src/core/params/rv-param-field';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvOp, RvSceneOp } from '../src/core/ops/rv-unified-ops';
import { applyForward, applyInverse, writeUserDataField } from '../src/core/hmi/scene/rv-scene-executors';
import { createParamApplyService, type FieldOp, type ParamApplyViewer } from '../src/core/params/rv-param-apply';
import { VariantStore } from '../src/core/variants/rv-variant-store';
import { getProblems, clearAllProblems } from '../src/core/hmi/problems-store';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';

const mocks = vi.hoisted(() => ({ materialize: vi.fn() }));
vi.mock('../src/plugins/models/PalletYard/yard-materialize', () => ({
  learnYardTemplates: () => new Map(),
  findYardNode: (root: Group, name: string) => root.getObjectByName(name),
  materializeYard: mocks.materialize,
}));
const owners: YardPlanning[] = [];
const previousTarget = getActiveEditTarget();
afterEach(() => { setActiveEditTarget(previousTarget); owners.splice(0).forEach(p => p.dispose()); vi.clearAllMocks(); clearAllProblems(); });

function fixture(authored: Record<string, unknown> = { Size: 2 }) {
  const node = new Group(); node.name = 'PalletYardRoot';
  node.userData.realvirtual = { PalletYard: structuredClone(authored) };
  let fail = false;
  let geometry = composeYard(2);
  mocks.materialize.mockImplementation(async (_v, _n, next) => {
    geometry = next; // A real materializer can fail after replacing paths and slots.
    if (fail) { fail = false; throw new Error('partial placement failure'); }
    return { pathsReplaced: true };
  });
  const drive = new Group(); drive.name = 'DriveRoot'; drive.userData.realvirtual = { Drive: { TargetSpeed: 100 } };
  const holds = new Set(['user']);
  const listeners = new Set<(e: unknown) => void>();
  const viewer = {
    documentOpenId: 1, currentModelRoot: node,
    registry: { getNode: (path: string) => path === 'DriveRoot' ? drive : node, getNodeByAddress: () => node, getAddressForNode: () => '#palletyard-root',
      getByPath: () => null, getComponentsAt: () => [] },
    on: (_event: string, fn: (e: unknown) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    emit: (_event: string, e: unknown) => listeners.forEach(fn => fn(e)),
    whenSceneReady: async () => {}, placements: { whenMaterialized: async () => {} },
    structuralEdit: async (fn: () => Promise<void>) => { try { await fn(); } finally { viewer.resetSimulation(); } },
    isSimulationPaused: true, setSimulationPaused: vi.fn((reason: string, paused: boolean) => { if (paused) holds.add(reason); else holds.delete(reason); }), resetSimulation: vi.fn(),
    simulationKernel: { desControl: () => ({ cancelFastForward: vi.fn() }) },
    markRenderDirty() {},
  };
  const planning = new YardPlanning(); owners.push(planning);
  planning.adoptDocument(node, { viewer, runtime: null, prepareUnbind() {} } as unknown as PlantParameterContext);
  const executor = {
    applyForward: (op: RvOp) => applyForward(op as RvSceneOp, { viewer: viewer as unknown as RVViewer }),
    applyInverse: (op: RvOp) => applyInverse(op as RvSceneOp, { viewer: viewer as unknown as RVViewer }),
  };
  const doc = new RvDocument({ id: 'yard', name: 'Yard', mode: 'scene', executor });
  let id = 0;
  const fields = () => node.userData.realvirtual.PalletYard as Record<string, unknown>;
  const write = (field: string, value: unknown) => doc.withTransaction('Set yard field', () => doc.applyOp({
    id: `field-${++id}`, ts: id, schemaV: 1, kind: 'setField', nodePath: node.name,
    componentType: 'PalletYard', fieldName: field, value, prev: fields()[field],
  }));
  setActiveEditTarget({ available: true, persistsTo: 'scene', documentKey: doc,
    setField: (path, type, field, value, prev) => doc.applyOp({ id: `target-${++id}`, ts: id, schemaV: 1,
      kind: 'setField', nodePath: path, componentType: type, fieldName: field, value, prev }),
    unsetField() {}, withTransaction: (label, fn) => doc.withTransaction(label, fn),
  });
  const edit = async (field: string, value: unknown) => { await write(field, value); await planning.fieldRebuild; };
  const service = createParamApplyService({ viewer: viewer as unknown as ParamApplyViewer,
    documentLoadId: () => 'yard', signal: () => new AbortController().signal });
  return { node, drive, holds, viewer, planning, doc, fields, edit, write, service, geometry: () => geometry, fail: () => { fail = true; } };
}

registerPalletYardSchema();
describe('PalletYard review regressions', () => {
  it('reset fields reconcile the final transaction state once and aborted or unchanged edits reset nothing', async () => {
    const f = fixture();
    await f.doc.withTransaction('Reset fields', async () => {
      await f.write('SlotsPerModule', 1);
      await f.write('StationActive.V2', false);
    });
    await f.planning.fieldRebuild;
    expect(f.viewer.resetSimulation).toHaveBeenCalledTimes(1);
    expect(mocks.materialize).not.toHaveBeenCalled();
    f.planning.reconcileBuiltFields(); // Acknowledge the fields used by the new binding.
    await expect(f.doc.withTransaction('Abort reset fields', async () => {
      await f.write('SlotsPerModule', 2);
      await f.write('StationActive.V2', true);
      throw new Error('abort reset');
    })).rejects.toThrow('abort reset');
    await f.planning.fieldRebuild;
    expect(f.fields()).toEqual({ Size: 2, SlotsPerModule: 1, 'StationActive.V2': false });
    await f.edit('SlotsPerModule', 1);
    expect(f.viewer.resetSimulation).toHaveBeenCalledTimes(1);
    expect(mocks.materialize).not.toHaveBeenCalled();
  });

  it.each([false, true])('writes without history reconcile even with another active document (busy: %s)', async busy => {
    const f = fixture();
    const other = new RvDocument({ id: 'other', name: 'Other', mode: 'scene', executor: {
      async applyForward() {}, async applyInverse() {},
    } });
    setActiveEditTarget({ ...getActiveEditTarget(), documentKey: other });
    const write = async () => {
      writeUserDataField(f.viewer as unknown as RVViewer, f.node.name, 'PalletYard', 'SlotsPerModule', 1);
      if (busy) {
        await Promise.resolve();
        expect(f.viewer.resetSimulation).not.toHaveBeenCalled();
      }
    };
    try {
      if (busy) await other.runExclusive(write); else await write();
      await f.planning.fieldRebuild;
      expect(f.viewer.resetSimulation).toHaveBeenCalledTimes(1);
      expect(mocks.materialize).not.toHaveBeenCalled();
      writeUserDataField(f.viewer as unknown as RVViewer, f.node.name, 'PalletYard', 'Size', 4);
      await f.planning.fieldRebuild;
      expect(f.geometry().size).toBe(4);
      expect(mocks.materialize.mock.calls.map(c => c[2].size)).toEqual([4]);
      expect(f.doc.opCount).toBe(0); expect(other.opCount).toBe(0);
    } finally { other.dispose(); }
  });

  it('an apply with unchanged composition or only live and reset fields never materializes', async () => {
    const f = fixture();
    // The apply body owns its single reset; the structural wrapper only joins it.
    vi.spyOn(f.viewer, 'structuralEdit').mockImplementation(async fn => { await fn(); });
    const op = (field: string, value: number): FieldOp => ({ address: '#palletyard-root', component: 'PalletYard', field, op: 'set', value });
    expect((await f.service.apply([op('Size', 2)], { origin: 'variant' })).ok).toBe(true);
    expect(f.viewer.resetSimulation).toHaveBeenCalledTimes(1);
    expect(mocks.materialize).not.toHaveBeenCalled();
    expect((await f.service.apply([op('ShippingEverySec', 900), op('SlotsPerModule', 1)], { origin: 'experiment' })).ok).toBe(true);
    expect(f.viewer.resetSimulation).toHaveBeenCalledTimes(2);
    expect(mocks.materialize).not.toHaveBeenCalled();
    await f.edit('BatteryThreshold', 25);
    await f.edit('SlotsPerModule', 2);
    expect(mocks.materialize).not.toHaveBeenCalled();
  });

  it('a composite Size and VehicleCount edit, undo and redo each reconcile once', async () => {
    const f = fixture();
    const reconcile = vi.spyOn(f.planning, 'reconcileStoredFields');
    await f.doc.withTransaction('Size and fleet', async () => {
      await f.write('Size', 4);
      await f.write('VehicleCount', 5);
    });
    await f.planning.fieldRebuild;
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(f.geometry().size).toBe(4);
    expect(f.geometry().counts.vehicles).toBe(5);
    expect(f.doc.opCount).toBe(1);
    await f.doc.undo(); await f.planning.fieldRebuild;
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(f.geometry()).toEqual(composeYard(2));
    await f.doc.redo(); await f.planning.fieldRebuild;
    expect(reconcile).toHaveBeenCalledTimes(3);
    expect(mocks.materialize.mock.calls.map(c => [c[2].size, c[2].counts.vehicles]))
      .toEqual([[4, 5], [2, 3], [4, 5]]);
  });

  it('a structural variant apply keeps its one rebuild and does not enqueue a field reconcile', async () => {
    const f = fixture();
    vi.spyOn(f.viewer, 'structuralEdit').mockImplementation(async fn => { await fn(); });
    const reconcile = vi.spyOn(f.planning, 'reconcileStoredFields');
    const result = await f.service.apply(['Size', 'VehicleCount'].map((field, i): FieldOp => ({
      address: '#palletyard-root', component: 'PalletYard', field, op: 'set', value: i === 0 ? 4 : 5,
    })), { origin: 'variant' });
    await f.planning.fieldRebuild;
    expect(result.ok).toBe(true);
    expect(reconcile).not.toHaveBeenCalled();
    expect(mocks.materialize).toHaveBeenCalledTimes(1);
    expect(f.geometry().size).toBe(4);
    expect(f.geometry().counts.vehicles).toBe(5);
    expect(f.viewer.resetSimulation).toHaveBeenCalledTimes(1);
    expect(f.doc.opCount).toBe(0);
  });

  it('the DES tutorial uses the scene-capable field command and its registered argument shape', () => {
    ensureComponentCommandsRegistered();
    const story = JSON.parse(readFileSync(resolve(__dirname, '../scripts/tutorial/storyboards/palletyard-des.json'), 'utf8'));
    const setup = story.setup.find((s: { id: string }) => s.id === 'component.setFields');
    expect(story.url).toContain('mode=des');
    expect(setup.args).toEqual({ path: 'PalletYard/PalletYardRoot', type: 'PalletYard', props: '{"Size":6}' });
    const command = commandRegistry.get(setup.id)!;
    expect(command.scope).toBe('none');
    expect(Object.keys(setup.args).sort()).toEqual(Object.keys(command.argsSchema!).sort());
    expect(story.setup.some((s: { id: string }) => s.id === 'editor.setField')).toBe(false);
    const help = readFileSync(resolve(__dirname, '../src/plugins/mcp-bridge/help/des.md'), 'utf8');
    expect(help).toContain('Hand edits use `component.setFields`');
  });

  it.each([undefined, maxVehiclesFor(2) + 1])('a failed Size edit keeps authored fields, history and the complete previous layout (%s)', async count => {
    const authored = { Size: 2, ...(count === undefined ? {} : { VehicleCount: count }) };
    const f = fixture(authored);
    const previous = structuredClone(f.geometry());
    f.fail();
    await f.edit('Size', 4);
    expect(f.fields()).toEqual({ ...authored, Size: 4 });
    expect(f.doc.captureHistory().ops).toHaveLength(1);
    expect(f.doc.getSnapshot()).toMatchObject({ canUndo: true, canRedo: false, dirty: true });
    expect(f.geometry()).toEqual(previous);
    expect(f.planning.currentConfig().vehicles).toHaveLength(defaultVehiclesFor(2));
    expect(mocks.materialize.mock.calls.map(c => c[2].size)).toEqual([4, 2]);
    expect(f.planning.failedRebuild).toMatchObject({ wanted: { size: 4 }, built: { size: 2 }, complete: true });
    expect(f.holds).toEqual(new Set(['user', 'pallet-yard-size-reconcile']));
    expect(getProblems()).toHaveLength(1);
    expect(getProblems()[0].title).toContain('Size 4');
    expect(getProblems()[0].detail).toContain('Size 2');
    // Retrying reconciles the authored value, without adding another history step.
    expect(await f.planning.reconcileStoredFields()).toBe(true);
    expect(f.geometry().counts.vehicles).toBe(count ?? 6);
    expect(defaultVehiclesFor(4)).toBe(6);
    expect(f.fields()).toEqual({ ...authored, Size: 4 });
    expect(f.doc.captureHistory().ops).toHaveLength(1);
    expect(getProblems()).toEqual([]);
    expect(f.holds).toEqual(new Set(['user']));
    const fresh = fixture(authored);
    await fresh.doc.replayOps(f.doc.captureHistory().ops); await fresh.planning.fieldRebuild;
    expect(fresh.fields()).toEqual(f.fields());
    expect(fresh.geometry().counts.vehicles).toBe(count ?? 6);
  });

  it('keeps both edits of a mixed-component composite after a rebuild failure', async () => {
    const f = fixture(); f.fail();
    await f.doc.withTransaction('Yard and Drive', async () => {
      await f.doc.applyOp({ id: 'size', ts: 1, schemaV: 1, kind: 'setField', nodePath: f.node.name,
        componentType: 'PalletYard', fieldName: 'Size', prev: 2, value: 4 });
      await f.doc.applyOp({ id: 'drive', ts: 2, schemaV: 1, kind: 'setField', nodePath: f.drive.name,
        componentType: 'Drive', fieldName: 'TargetSpeed', prev: 100, value: 500 });
    });
    await f.planning.fieldRebuild;
    expect(f.fields()).toEqual({ Size: 4 });
    expect(f.drive.userData.realvirtual.Drive.TargetSpeed).toBe(500);
    expect(f.doc.captureHistory().ops).toHaveLength(1);
    expect(f.doc.captureHistory().redoOps).toEqual([]);
    expect(f.geometry()).toEqual(composeYard(2));
    expect(f.holds).toEqual(new Set(['user', 'pallet-yard-size-reconcile']));
  });

  it('applies and records unrelated Drive edits normally while the failed state is open', async () => {
    const f = fixture(); f.fail(); await f.edit('Size', 4);
    await f.doc.applyOp({ id: 'late-drive', ts: 3, schemaV: 1, kind: 'setField', nodePath: f.drive.name,
      componentType: 'Drive', fieldName: 'TargetSpeed', prev: 100, value: 900 });
    expect(f.drive.userData.realvirtual.Drive.TargetSpeed).toBe(900);
    expect(f.doc.captureHistory().ops).toHaveLength(2);
    expect(getProblems()).toHaveLength(1);
    expect(f.holds).toEqual(new Set(['user', 'pallet-yard-size-reconcile']));
  });

  it.each([undefined, maxVehiclesFor(2) + 1])('undo reconciles a failed edit without rebuilding and redo can fail again with one problem (%s)', async count => {
    const authored = { Size: 2, ...(count === undefined ? {} : { VehicleCount: count }) };
    const f = fixture(authored); f.fail(); await f.edit('Size', 4);
    const builds = mocks.materialize.mock.calls.length;
    const reconciles = vi.spyOn(f.planning, 'reconcileStoredFields');
    await f.doc.undo(); await f.planning.fieldRebuild;
    expect(reconciles).toHaveBeenCalledTimes(1);
    expect(mocks.materialize).toHaveBeenCalledTimes(builds);
    expect(f.fields().Size).toBe(2); expect(f.geometry().size).toBe(2);
    expect(f.fields()).toEqual(authored);
    expect(f.geometry().counts.vehicles).toBe(defaultVehiclesFor(2));
    expect(getProblems()).toEqual([]); expect(f.planning.failedRebuild).toBeNull();
    expect(f.holds).toEqual(new Set(['user']));
    expect(f.doc.getSnapshot()).toMatchObject({ canUndo: false, canRedo: true });
    f.fail(); await f.doc.redo(); await f.planning.fieldRebuild;
    expect(f.fields().Size).toBe(4); expect(f.geometry().size).toBe(2);
    expect(f.fields()).toEqual({ ...authored, Size: 4 });
    expect(f.doc.captureHistory().ops).toHaveLength(1);
    expect(getProblems()).toHaveLength(1);
    expect(f.holds).toEqual(new Set(['user', 'pallet-yard-size-reconcile']));
    expect(await f.planning.reconcileStoredFields()).toBe(true);
    if (count === undefined) expect(f.geometry().counts.vehicles).toBe(6);
    else expect(f.geometry().counts.vehicles).toBe(count);
  });

  it('failed undo keeps its authored result and history position', async () => {
    const f = fixture(); await f.edit('Size', 4);
    f.fail(); await f.doc.undo(); await f.planning.fieldRebuild;
    expect(f.fields().Size).toBe(2); expect(f.geometry().size).toBe(4);
    expect(f.doc.getSnapshot()).toMatchObject({ canUndo: false, canRedo: true });
    expect(getProblems()).toHaveLength(1);
    await f.doc.redo(); await f.planning.fieldRebuild;
    expect(f.fields().Size).toBe(4); expect(f.geometry().size).toBe(4);
    expect(getProblems()).toEqual([]);
  });

  it.each([false, true])('owns the hold after a failure (restore fails: %s), clears only on reconcile or dispose', async restoreFails => {
    const f = fixture();
    if (restoreFails) mocks.materialize.mockRejectedValueOnce(new Error('build')).mockRejectedValueOnce(new Error('restore'));
    else f.fail();
    await f.edit('Size', 4);
    expect(f.holds).toEqual(new Set(['user', 'pallet-yard-size-reconcile']));
    expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toHaveLength(1);
    expect(f.planning.failedRebuild?.complete).toBe(!restoreFails);
    if (restoreFails) expect(getProblems()[0].detail).toContain('incomplete');
    expect(await f.planning.reconcileStoredFields()).toBe(true);
    expect(f.geometry().size).toBe(4); expect(getProblems()).toEqual([]);
    expect(f.holds).toEqual(new Set(['user']));
    f.fail(); await f.edit('Size', 2);
    expect(getProblems()).toHaveLength(1);
    f.planning.dispose();
    expect(getProblems()).toEqual([]); expect(f.holds).toEqual(new Set(['user']));
  });

  it('an aborted or failed later edit retains an unresolved failure hold and problem', async () => {
    const f = fixture(); f.fail(); await f.edit('Size', 4);
    const problem = getProblems()[0];
    // Rollback still leaves authored Size 4. Its normal reconcile retries that
    // value, and a continuing loader failure must keep the existing hold.
    f.fail();
    await expect(f.doc.withTransaction('Aborted edit', async () => {
      await f.doc.applyOp({ id: 'aborted-size', ts: 3, schemaV: 1, kind: 'setField', nodePath: f.node.name,
        componentType: 'PalletYard', fieldName: 'Size', prev: 4, value: 6 });
      throw new Error('abort');
    })).rejects.toThrow('abort');
    await f.planning.fieldRebuild;
    expect(getProblems()).toEqual([problem]);
    expect(f.fields().Size).toBe(4);
    expect(mocks.materialize.mock.calls.map(c => c[2].size)).toEqual([4, 2, 4, 2]);
    expect(f.holds).toEqual(new Set(['user', 'pallet-yard-size-reconcile']));
    f.fail(); await f.edit('Size', 6);
    expect(f.fields().Size).toBe(6); expect(f.geometry().size).toBe(2);
    expect(getProblems()).toHaveLength(1);
    expect(f.holds).toEqual(new Set(['user', 'pallet-yard-size-reconcile']));
  });

  it('an aborted later edit can resolve a failure only by successfully rebuilding the still-authored fields', async () => {
    const f = fixture(); f.fail(); await f.edit('Size', 4);
    await expect(f.doc.withTransaction('Abort later Size', async () => {
      await f.write('Size', 6);
      throw new Error('abort');
    })).rejects.toThrow('abort');
    await f.planning.fieldRebuild;
    expect(f.fields().Size).toBe(4);
    expect(mocks.materialize.mock.calls.map(c => c[2].size)).toEqual([4, 2, 4]);
    expect(f.geometry().size).toBe(4);
    expect(f.doc.opCount).toBe(1);
    expect(f.planning.failedRebuild).toBeNull();
    expect(getProblems()).toEqual([]);
    expect(f.holds).toEqual(new Set(['user']));
  });

  it.each([false, true])('draft replay reconciles once per replayed size entry, ends in the final state and preserves the trailing Drive edit (failure: %s)', async failed => {
    const f = fixture(); if (failed) f.fail();
    const reconcile = vi.spyOn(f.planning, 'reconcileStoredFields');
    const replayedOps: RvOp[] = [
      { id: 'size-3', ts: 1, schemaV: 1, kind: 'setField', nodePath: f.node.name, componentType: 'PalletYard', fieldName: 'Size', prev: 2, value: 3 },
      { id: 'size-4', ts: 2, schemaV: 1, kind: 'setField', nodePath: f.node.name, componentType: 'PalletYard', fieldName: 'Size', prev: 3, value: 4 },
      { id: 'drive', ts: 3, schemaV: 1, kind: 'setField', nodePath: f.drive.name, componentType: 'Drive', fieldName: 'TargetSpeed', prev: 100, value: 500 },
    ];
    const rebuildEntries = replayedOps.filter(op => op.kind === 'setField'
      && op.componentType === 'PalletYard' && YARD_STRUCTURAL_FIELDS.includes(op.fieldName)).length;
    // Finish the replay while the library loads. If loading fails, the queued
    // reconcile must still encounter the unavailable library rather than recover.
    let release!: () => void;
    const loading = new Promise<void>(resolve => { release = resolve; });
    const readiness = vi.spyOn(f.viewer, 'whenSceneReady').mockImplementationOnce(() => loading)
      .mockImplementation(async () => { if (failed) throw new Error('replay library is still unavailable'); });
    try {
      await f.doc.replayOps(replayedOps);
      release();
      await f.planning.fieldRebuild;
      // LOP 333: set back to exactly 1 once RvDocument holds busy across a draft replay.
      expect(reconcile).toHaveBeenCalledTimes(rebuildEntries);
      expect(mocks.materialize.mock.calls.map(c => c[2].size)).toEqual(failed ? [4, 2] : [4]);
      expect(f.fields()).toEqual({ Size: 4 });
      expect(f.drive.userData.realvirtual.Drive.TargetSpeed).toBe(500);
      expect(f.doc.opCount).toBe(3);
      expect(f.geometry()).toEqual(composeYard(failed ? 2 : 4));
      expect(getProblems()).toHaveLength(failed ? 1 : 0);
      expect(f.holds).toEqual(new Set(failed ? ['user', 'pallet-yard-size-reconcile'] : ['user']));
    } finally { release(); readiness.mockRestore(); }
  });

  it('records the write before rebuilding and abandons all recovery work after a document switch', async () => {
    const f = fixture();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    mocks.materialize.mockImplementationOnce(async () => { await wait; throw new Error('document closed'); });
    const undo = vi.spyOn(f.doc, 'undo');
    await f.write('Size', 4);
    const rebuild = f.planning.fieldRebuild;
    expect(f.fields().Size).toBe(4); expect(f.doc.opCount).toBe(1);
    expect(f.holds.has('pallet-yard-size-reconcile')).toBe(true);
    const newRoot = new Group(); newRoot.userData.realvirtual = { PalletYard: { Size: 6 } };
    const oldAuthored = structuredClone(f.fields());
    const oldHistory = f.doc.captureHistory();
    f.viewer.documentOpenId++; f.viewer.currentModelRoot = newRoot;
    f.planning.dispose();
    const holdCalls = f.viewer.setSimulationPaused.mock.calls.length;
    release(); await rebuild;
    expect(undo).not.toHaveBeenCalled();
    expect(f.fields()).toEqual(oldAuthored); expect(f.doc.captureHistory()).toEqual(oldHistory);
    expect(newRoot.userData.realvirtual.PalletYard).toEqual({ Size: 6 });
    expect(f.viewer.setSimulationPaused).toHaveBeenCalledTimes(holdCalls);
    expect(mocks.materialize).toHaveBeenCalledTimes(1);
    expect(getProblems()).toEqual([]); expect(f.holds).toEqual(new Set(['user']));
  });

  it('catches throwing synchronous checks and resolves numbered types like other registry capabilities', () => {
    const off = registerFieldCandidateCheck('TestCandidate', () => { throw new Error('validator exploded'); });
    const exact = registerFieldCandidateCheck('TestCandidate_1', () => 'Exact check');
    try {
      expect(componentFieldRefusal('TestCandidate_2', {}, {})).toBe('Component field validation failed');
      expect(componentFieldRefusal('TestCandidate_1', {}, {})).toBe('Exact check');
    } finally { off(); exact(); }
  });

  it('invokes apply validators once and returns a defined failure for a throwing validator', async () => {
    const f = fixture();
    const original = paramValidatorOf('PalletYard')!;
    const validate = vi.fn(original);
    const op: FieldOp = { address: '#palletyard-root', component: 'PalletYard', field: 'Size', op: 'set', value: 4 };
    registerParamValidator('PalletYard', validate);
    try {
      expect((await f.service.apply([op], { origin: 'variant' })).ok).toBe(true);
      expect(validate).toHaveBeenCalledTimes(1);
      registerParamValidator('PalletYard', () => { throw new Error('validator exploded'); });
      const result = await f.service.apply([{ ...op, value: 2 }], { origin: 'variant' });
      expect(result).toMatchObject({ ok: false, error: 'rebuild-failed', detail: 'validator exploded' });
      expect(f.fields().Size).toBe(4); expect(f.geometry().size).toBe(4);
    } finally { registerParamValidator('PalletYard', original); }
  });

  it('activates real variants through 2 -> 4-with-A3 -> Base and 4-with-A3 -> another size-2 variant', async () => {
    const f = fixture();
    const store = new VariantStore({ apply: ops => f.service.apply(ops, { origin: 'variant' }),
      readBase: f.service.readBase, check: f.service.checkValue });
    const big = store.create('Large'); const small = store.create('Small');
    if (!big.ok || !big.id || !small.ok || !small.id) throw new Error('variant creation failed');
    const key = (field: string) => ({ address: '#palletyard-root', component: 'PalletYard', field });
    expect((await store.set(big.id, key('Size'), 4)).ok).toBe(true);
    expect((await store.set(big.id, key('StationRatePerHour.A3'), 70)).ok).toBe(true);
    expect((await store.set(small.id, key('Size'), 2)).ok).toBe(true);
    for (const destination of [null, small.id]) {
      expect((await store.activate(big.id)).ok).toBe(true);
      expect(f.geometry().size).toBe(4);
      expect(f.fields()['StationRatePerHour.A3']).toBe(70);
      const result = await store.activate(destination);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      expect(f.geometry().size).toBe(2);
      expect(f.fields()).toEqual({ Size: 2 });
    }
    const invalid: FieldOp = { ...key('StationRatePerHour.A3'), op: 'set', value: 70 };
    expect(await f.service.apply([invalid], { origin: 'variant' })).toMatchObject({ ok: false, error: 'invalid' });
    f.fields()['StationRatePerHour.A3'] = 65;
    expect((await f.service.apply([{ ...key('BatteryThreshold'), op: 'set', value: 25 }], { origin: 'variant' })).ok).toBe(true);
    expect(f.fields()['StationRatePerHour.A3']).toBe(65);
    f.fields()['StationRatePerHour.A99'] = 55;
    expect((await f.service.apply([{ ...key('StationRatePerHour.A99'), op: 'unset' }], { origin: 'variant' })).ok).toBe(true);
    expect(f.fields()).not.toHaveProperty('StationRatePerHour.A99');
    expect(getProblems()).toEqual([]);
  });
});
