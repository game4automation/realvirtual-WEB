// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Group, type Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { registerAllBehaviors } from '../src/core/behaviors';
import { createParamApplyService, type FieldOp, type ParamApplyViewer } from '../src/core/params/rv-param-apply';
import { PalletYardPlugin } from '../src/plugins/models/PalletYard';
import { composeYard, defaultVehiclesFor, maxVehiclesFor } from '../src/plugins/models/PalletYard/yard-compose';
import { YARD_STRUCTURAL_FIELDS } from '../src/plugins/models/PalletYard/yard-schema';
import { yardConfigOf, yardFieldChangeLogOf } from '../src/plugins/models/PalletYard/yard-runtime';
import { writeUserDataField } from '../src/core/hmi/scene/rv-scene-executors';
import type { DESRunner } from '../src/plugins/des/des-runner';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { getProblems } from '../src/core/hmi/problems-store';
import { getDefaultPathNetwork } from '../src/core/engine/rv-path-network';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { getActiveEditTarget, setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { updateInspectorField } from '../src/core/hmi/rv-property-inspector';
import { applyLiveEdit } from '../src/core/hmi/rv-value-resolver';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { clearShared } from './helpers/agv-harness';
import { devAssetAvailable } from './fixtures/dev-asset-available';

const URL = '/demo-realvirtual/PalletYard.glb';
const AVAILABLE = await devAssetAvailable(URL);
let h: TestViewerHandle;
let v: RVViewer;
let plugin: PalletYardPlugin;
let root: Object3D;
let doc: AssetDocument;
const abort = new AbortController();
let resets = 0;
let offReset: (() => void) | undefined;
const previousTarget = getActiveEditTarget();
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean): Promise<void> {
  const start = performance.now();
  while (!test()) {
    if (performance.now() - start > 30_000) throw new Error('yard edit did not settle');
    await sleep(20);
  }
}
const extras = (): Record<string, unknown> => root.userData.realvirtual.PalletYard;
const cfg = () => yardConfigOf(plugin.runtime!);
const flushLive = () => {
  const runtime = plugin.runtime!;
  const manager = (v.simulationKernel!.desControl() as unknown as DESRunner).getManager();
  manager.processUpTo(runtime.clock.now(), 1e8); runtime.frame();
};
const placedVehicles = () => root.children.filter(n => /^Stapler_\d+$/.test(n.name) && v.placements.instanceOf(n) !== null);
const service = () => createParamApplyService({ viewer: v as unknown as ParamApplyViewer,
  documentLoadId: () => 'yard-root-fields', signal: () => abort.signal });
const op = (field: string, value: number): FieldOp => ({
  address: v.registry!.getAddressForNode(root)!, component: 'PalletYard', field, op: 'set', value,
});
const write = (field: string, value: number) => doc.withTransaction('Set yard field', () => doc.setFieldAwaited(
  v.registry!.getPathForNode(root)!, 'PalletYard', field, value, extras()[field],
));
const edit = async (field: string, value: number) => {
  const before = doc.getSnapshot().opCount;
  await write(field, value);
  expect(doc.getSnapshot().opCount).toBe(before + 1);
};
const settled = async () => { await plugin.yardPlanning.fieldRebuild; await until(() => !v.inStructuralEdit && plugin.runtime !== null); };
const placementGeometry = () => root.children.filter(n => n.userData?.realvirtual?.AssetReference)
  .map(n => ({ name: n.name, position: n.position.toArray(), quaternion: n.quaternion.toArray() }))
  .sort((a, b) => a.name.localeCompare(b.name));

beforeAll(async () => {
  if (!AVAILABLE) return;
  clearShared();
  h = await createTestViewer('webgl'); v = h.viewer;
  v.loop.setPaused('yard-root-fields', true);
  registerAllBehaviors(v.behaviors);
  // No planning registry: all six scalars must work from the document alone.
  plugin = new PalletYardPlugin(); v.use(plugin);
  await v.loadModel(URL); await v.whenSceneReady(); await Promise.resolve();
  root = v.currentModelRoot!.getObjectByName('PalletYardRoot')!;
  v.scene.updateMatrixWorld(true);
  v.simulationKernel!.setMode('des'); await Promise.resolve();
  v.resetSimulation(); await settled();
  doc = scratchAssetDocument(v, 'YardFields');
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc, documentKey: doc.document,
    setField: (...args) => doc.setFieldAwaited(...args), unsetField: (...args) => doc.unsetField(...args),
    withTransaction: (label, fn) => doc.withTransaction(label, fn),
  });
  offReset = v.on('simulation-reset', () => { resets++; });
}, 300_000);

afterAll(async () => {
  setActiveEditTarget(previousTarget); abort.abort(); offReset?.(); doc?.dispose(); await sleep(300); h?.dispose(); clearShared();
});

describe.skipIf(!AVAILABLE)('root field edits on the baked PalletYard', () => {
  it('a document without the new fields uses the previous defaults', () => {
    for (const field of ['SlotsPerModule', 'ShippingEverySec', 'ShippingDurationSec', 'BatteryThreshold', 'BatteryTarget']) {
      expect(extras()).not.toHaveProperty(field);
    }
    expect(cfg().shippingPauses).toMatchObject({ everySec: 1200, durationSec: 300 });
    expect(cfg().battery).toMatchObject({ threshold: 30, target: 80 });
    expect(cfg().stations.filter(s => s.kind === 'buffer')).toHaveLength(6);
    expect(placedVehicles()).toHaveLength(defaultVehiclesFor(2));
  });

  it('shipping and battery edits, undo and redo act live with no reset or rebuild', async () => {
    const runtime = plugin.runtime!;
    const rebuilt = vi.spyOn(plugin.yardPlanning, 'rebuildYard');
    const before = resets;
    const manager = (v.simulationKernel!.desControl() as unknown as DESRunner).getManager();
    for (let time = 1; time <= 120; time++) {
      runtime.clock.schedule(time, () => {}); manager.processUpTo(time, 1e8); runtime.frame();
    }
    const timeBefore = runtime.clock.now();
    expect(timeBefore).toBeGreaterThan(0);
    await edit('ShippingEverySec', 600);
    await edit('BatteryThreshold', 25); flushLive();
    expect(cfg().shippingPauses.everySec).toBe(600);
    expect(cfg().battery.threshold).toBe(25);
    await doc.undo(); flushLive();
    expect(cfg().battery.threshold).toBe(30);
    await doc.redo(); flushLive();
    expect(cfg().battery.threshold).toBe(25);
    expect(plugin.runtime).toBe(runtime);
    expect(runtime.clock.now()).toBe(timeBefore);
    expect(resets).toBe(before);
    expect(rebuilt).not.toHaveBeenCalled(); rebuilt.mockRestore();
  });

  it('slots edit, undo and redo each reset once without rebuilding', async () => {
    const rebuilt = vi.spyOn(plugin.yardPlanning, 'rebuildYard');
    let before = resets;
    await edit('SlotsPerModule', 1); await settled();
    expect(resets - before).toBe(1);
    expect(cfg().stations.filter(s => s.kind === 'buffer').map(s => s.id)).toEqual(['P1', 'P4']);
    before = resets;
    await doc.undo(); await settled();
    expect(resets - before).toBe(1);
    expect(cfg().stations.filter(s => s.kind === 'buffer')).toHaveLength(6);
    before = resets;
    await doc.redo(); await settled();
    expect(resets - before).toBe(1);
    expect(rebuilt).not.toHaveBeenCalled(); rebuilt.mockRestore();
  }, 120_000);

  it('idle production live writes reach the clock without history and matching values have no effects', async () => {
    const runtime = plugin.runtime!;
    const before = resets;
    const history = doc.document.opCount;
    const path = v.registry!.getPathForNode(root)!;
    const prior = cfg().shippingPauses.everySec;
    const next = prior === 900 ? 1000 : 900;
    const logBefore = yardFieldChangeLogOf(runtime).length;
    const rebuild = vi.spyOn(plugin.yardPlanning, 'rebuildYard');
    const replan = vi.spyOn(runtime, 'replanPauses');
    const retime = vi.spyOn(runtime, 'retimeTakt');
    const dispatch = vi.spyOn(runtime, 'dispatchAll');
    const saved = structuredClone(extras());
    try {
      writeUserDataField(v, path, 'PalletYard', 'ShippingEverySec', next);
      expect(runtime.pendingScheduleNow).toBeGreaterThan(0);
      await Promise.resolve();
      expect(runtime.pendingScheduleNow).toBe(0);
      expect(cfg().shippingPauses.everySec).toBe(next);
      expect(yardFieldChangeLogOf(runtime).slice(logBefore)).toEqual([expect.objectContaining({
        field: 'ShippingEverySec', from: prior, to: next,
      })]);
      expect(replan).toHaveBeenCalledTimes(1);
      replan.mockClear(); retime.mockClear(); dispatch.mockClear();
      for (const field of ['ShippingEverySec', 'ShippingDurationSec', 'StationRatePerHour.A1', 'BatteryThreshold', 'BatteryTarget']) {
        const value = field === 'ShippingEverySec' ? next : field === 'ShippingDurationSec' ? cfg().shippingPauses.durationSec
          : field === 'BatteryThreshold' ? cfg().battery.threshold : field === 'BatteryTarget' ? cfg().battery.target
          : 3600 / cfg().production.intervalPerOutput![0];
        writeUserDataField(v, path, 'PalletYard', field, value);
      }
      await Promise.resolve();
      expect(yardFieldChangeLogOf(runtime)).toHaveLength(logBefore + 1);
      expect(replan).not.toHaveBeenCalled();
      expect(retime).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(rebuild).not.toHaveBeenCalled();
      expect(doc.document.opCount).toBe(history);
      expect(resets).toBe(before);
      expect(plugin.runtime).toBe(runtime);
    } finally {
      root.userData.realvirtual.PalletYard = saved;
      writeUserDataField(v, path, 'PalletYard', 'ShippingEverySec', prior); flushLive();
      rebuild.mockRestore(); replan.mockRestore(); retime.mockRestore(); dispatch.mockRestore();
    }
  });

  it('an optimistic Inspector Size edit, undo and redo notify, rebuild and reset once per write', async () => {
    const rebuilt = vi.spyOn(plugin.yardPlanning, 'rebuildYard');
    const path = v.registry!.getPathForNode(root)!;
    const notified = vi.fn();
    const off = v.on('component-field-changed', e => {
      if (e.nodePath === path && e.componentType === 'PalletYard' && e.fieldName === 'Size') notified(e);
    });
    const previousTarget = getActiveEditTarget();
    const editor = new RvExtrasEditorPlugin();
    (editor as unknown as { _viewer: RVViewer })._viewer = v;
    let pending: Promise<void> | undefined;
    const target: EditTarget = {
      available: true, persistsTo: 'asset', assetDocument: doc, documentKey: doc.document,
      setField: (...args) => { pending = doc.setFieldAwaited(...args); return pending; },
      unsetField: (...args) => { doc.unsetField(...args); },
      withTransaction: (label, fn) => doc.withTransaction(label, fn),
    };
    const optimisticLive = vi.fn(applyLiveEdit);
    const before = resets;
    const expectWrite = async (size: number, writes: number) => {
      await settled();
      expect(notified).toHaveBeenCalledTimes(writes);
      expect(rebuilt).toHaveBeenCalledTimes(writes);
      expect(resets - before).toBe(writes);
      expect(plugin.yard.size).toBe(size);
      expect(placedVehicles()).toHaveLength(defaultVehiclesFor(size));
      expect(plugin.yard.counts.vehicles).toBeLessThanOrEqual(maxVehiclesFor(size));
      expect(cfg().stations.filter(s => s.kind === 'pick')).toHaveLength(size);
    };
    setActiveEditTarget(target);
    try {
      expect(v.registry!.getByPath('PalletYard', path)).toBeFalsy();
      const count = doc.getSnapshot().opCount;
      await doc.withTransaction('Set yard field', async () => {
        expect(updateInspectorField(editor, v, path, 'PalletYard', 'Size', 4, optimisticLive)).toBe(true);
        expect(extras().Size).toBe(4); // the ordinary optimistic edit reflects the synchronous candidate check
        expect(optimisticLive).toHaveBeenCalledTimes(1);
        expect(notified).not.toHaveBeenCalled(); // the queued document write owns the notification
        expect(pending).toBeDefined();
        await pending;
      });
      expect(doc.getSnapshot().opCount).toBe(count + 1);
      await expectWrite(4, 1);
      await doc.undo(); await expectWrite(2, 2);
      await doc.redo(); await expectWrite(4, 3);
      await edit('Size', 2); await expectWrite(2, 4);
      expect(optimisticLive).toHaveBeenCalledTimes(1);
    } finally {
      setActiveEditTarget(previousTarget);
      off(); rebuilt.mockRestore();
    }
  }, 300_000);

  it('a missing library file keeps the edit and history, restores all placements and holds until undo', async () => {
    expect((await service().apply([{ ...op('VehicleCount', 5), op: 'unset' }], { origin: 'variant' })).ok).toBe(true);
    await settled();
    const place = v.structural.place.bind(v.structural);
    let refused = false;
    const placement = vi.spyOn(v.structural, 'place').mockImplementation(spec => {
      if (!refused && spec.name === 'Conveyor_V3') {
        refused = true;
        return Promise.reject(new Error('test: missing library file for Conveyor_V3'));
      }
      return place(spec);
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = resets;
    try {
      const historyBefore = doc.getSnapshot().opCount;
      const geometry = placementGeometry();
      const authored = structuredClone(extras());
      const userPaused = v.runtime.pauseReasons.includes('user');
      const cancelFastForward = vi.spyOn(v.simulationKernel!.desControl()!, 'cancelFastForward');
      try {
        await write('Size', 4); await plugin.yardPlanning.fieldRebuild; await settled();
        expect(refused).toBe(true);
        expect(doc.getSnapshot().opCount).toBe(historyBefore + 1);
        expect(doc.document.canUndo()).toBe(true);
        expect(doc.document.canRedo()).toBe(false);
        expect(extras()).toEqual({ ...authored, Size: 4 });
        expect(extras()).not.toHaveProperty('VehicleCount');
        expect(placementGeometry()).toEqual(geometry);
        expect(plugin.yard.size).toBe(2);
        expect(placedVehicles()).toHaveLength(3);
        expect(cfg().vehicles).toHaveLength(3);
        for (const p of composeYard(2).pathGraph) expect(getDefaultPathNetwork().get(p.id)).toBeTruthy();
        expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toHaveLength(1);
        expect(v.runtime.pauseReasons).toContain('pallet-yard-size-reconcile');
        expect(v.runtime.pauseReasons.includes('user')).toBe(userPaused);
        expect(cancelFastForward).toHaveBeenCalled();
        expect(resets - before).toBe(1);
        const rebuild = vi.spyOn(plugin.yardPlanning, 'rebuildYard');
        await doc.undo(); await settled();
        expect(rebuild).not.toHaveBeenCalled(); rebuild.mockRestore();
        expect(extras()).toEqual(authored);
        expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toEqual([]);
        expect(v.runtime.pauseReasons).not.toContain('pallet-yard-size-reconcile');
        // The same redo fails again and replaces the fixed Problems entry.
        refused = false;
        await doc.redo(); await settled();
        expect(extras().Size).toBe(4);
        expect(placementGeometry()).toEqual(geometry);
        expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toHaveLength(1);
        expect(v.runtime.pauseReasons).toContain('pallet-yard-size-reconcile');
        await doc.undo(); await settled();
        expect(v.runtime.pauseReasons).not.toContain('pallet-yard-size-reconcile');
        expect(v.runtime.pauseReasons.includes('user')).toBe(userPaused);
      } finally { cancelFastForward.mockRestore(); }
      const runtime = plugin.runtime!;
      const manager = (v.simulationKernel!.desControl() as unknown as DESRunner).getManager();
      const start = Math.ceil(manager.currentTime);
      for (let time = start + 1; time <= start + 120; time++) {
        runtime.clock.schedule(time, () => {}); manager.processUpTo(time, 1e8); runtime.frame();
      }
      expect(runtime.counters.produced).toBeGreaterThan(0);
      await edit('Size', 4); await settled();
      expect(placedVehicles()).toHaveLength(6);
      expect(extras()).not.toHaveProperty('VehicleCount');
      await doc.undo(); await plugin.yardPlanning.fieldRebuild; await settled();
      expect(plugin.yard.size).toBe(2);
      await doc.redo(); await plugin.yardPlanning.fieldRebuild; await settled();
      expect(placedVehicles()).toHaveLength(6);
    } finally { placement.mockRestore(); warning.mockRestore(); }
    expect((await service().apply([op('Size', 2)], { origin: 'variant' })).ok).toBe(true);
    await settled();
  }, 300_000);

  it('a variant with live and reset fields resets once without rebuilding; Size rebuilds once', async () => {
    const rebuilt = vi.spyOn(plugin.yardPlanning, 'rebuildYard');
    let before = resets;
    const applied = await service().apply([op('ShippingEverySec', 900), op('SlotsPerModule', 2)], { origin: 'variant' });
    expect(applied.ok, JSON.stringify(applied)).toBe(true); await settled();
    expect(resets - before).toBe(1);
    expect(rebuilt).not.toHaveBeenCalled();
    expect(cfg().shippingPauses.everySec).toBe(900);
    expect(cfg().stations.filter(s => s.kind === 'buffer')).toHaveLength(4);
    before = resets;
    expect((await service().apply([op('Size', 4)], { origin: 'variant' })).ok).toBe(true); await settled();
    expect(resets - before).toBe(1);
    expect(rebuilt).toHaveBeenCalledTimes(1);
    expect(plugin.yard.size).toBe(4);
    expect(placedVehicles()).toHaveLength(defaultVehiclesFor(4));
    rebuilt.mockRestore();
  }, 240_000);

  it('a size reduction with too many authored vehicles is refused equally by apply and hand edits', async () => {
    expect((await service().apply([op('VehicleCount', 9)], { origin: 'variant' })).ok).toBe(true);
    const reduced = await service().apply([op('Size', 2)], { origin: 'variant' });
    expect(reduced).toMatchObject({ ok: false, error: 'invalid' });
    await settled();
    expect(extras()).toMatchObject({ Size: 4, VehicleCount: 9 });
    expect(placedVehicles()).toHaveLength(9);
    const inspector = new RvExtrasEditorPlugin();
    (inspector as unknown as { _viewer: RVViewer })._viewer = v;
    expect(inspector.updateOverlayField(v.registry!.getPathForNode(root)!, 'PalletYard', 'Size', 2)).toBe(false);
    expect(inspector.lastRefusal).toContain('At most');
    expect(placedVehicles()).toHaveLength(9);
    expect(extras()).toMatchObject({ Size: 4, VehicleCount: 9 });
    expect((await service().apply([op('Size', 4), op('VehicleCount', 5)], { origin: 'variant' })).ok).toBe(true);
    await edit('Size', 2); await settled();
    expect(placedVehicles()).toHaveLength(5);
  }, 300_000);
  it('restores partial load materialization and runs the restored layout before a successful retry', async () => {
    expect((await service().apply([op('Size', 2), { ...op('VehicleCount', 5), op: 'unset' }], { origin: 'variant' })).ok).toBe(true);
    await settled();
    extras().Size = 4; // Stored fields can differ from the source geometry on load.
    const authored = structuredClone(extras());
    const place = v.structural.place.bind(v.structural);
    let failed = false;
    const placement = vi.spyOn(v.structural, 'place').mockImplementation(spec => {
      if (!failed && spec.name === 'Conveyor_V3') {
        failed = true; return Promise.reject(new Error('partial load materialization'));
      }
      return place(spec);
    });
    const rebuilt = vi.spyOn(plugin.yardPlanning, 'rebuildFromStoredCount');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await plugin.yardPlanning.reconcileStoredFields(); await settled();
      expect(failed).toBe(true);
      expect(rebuilt).toHaveBeenCalledOnce();
      expect(extras()).toEqual(authored);
      expect(plugin.yard.size).toBe(2);
      expect(root.children.filter(n => n.userData?.realvirtual?.AssetReference).map(n => n.name).sort())
        .toEqual(plugin.yard.placements.map(p => p.id).sort());
      expect(placedVehicles()).toHaveLength(3);
      expect(cfg().vehicles).toHaveLength(3);
      expect(v.runtime.pauseReasons).toContain('pallet-yard-size-reconcile');
      expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toHaveLength(1);
      const restored = placementGeometry();
      // Restore an authored value through a normal edit, without rebuilding the
      // complete size-2 layout recovered by the failed load reconciliation.
      await edit('Size', 2); await settled();
      expect(extras().Size).toBe(2);
      expect(plugin.yard.size).toBe(2);
      expect(placementGeometry()).toEqual(restored);
      expect(rebuilt).toHaveBeenCalledOnce();
      expect(v.runtime.pauseReasons).not.toContain('pallet-yard-size-reconcile');
      expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toEqual([]);
      const restoredRuntime = plugin.runtime!;
      const restoredManager = (v.simulationKernel!.desControl() as unknown as DESRunner).getManager();
      for (let time = 1; time <= 120; time++) {
        restoredRuntime.clock.schedule(time, () => {}); restoredManager.processUpTo(time, 1e8); restoredRuntime.frame();
      }
      expect(restoredRuntime.counters.produced).toBeGreaterThan(0);
      extras().Size = 4;
      await plugin.yardPlanning.reconcileStoredFields(); await settled();
      expect(plugin.yard.size).toBe(4);
      expect(cfg().vehicles).toHaveLength(6);
      expect(v.runtime.pauseReasons).not.toContain('pallet-yard-size-reconcile');
      expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toEqual([]);
      const runtime = plugin.runtime!;
      const manager = (v.simulationKernel!.desControl() as unknown as DESRunner).getManager();
      for (let time = 1; time <= 120; time++) {
        runtime.clock.schedule(time, () => {}); manager.processUpTo(time, 1e8); runtime.frame();
      }
      expect(runtime.counters.produced).toBeGreaterThan(0);
    } finally { placement.mockRestore(); rebuilt.mockRestore(); warning.mockRestore(); }
  }, 300_000);

  it.each([false, true])('draft replay builds once per replayed size entry and preserves Drive (failure: %s)', async failed => {
    expect((await service().apply([op('Size', 2)], { origin: 'variant' })).ok).toBe(true);
    await settled();
    // An independent authored component, outside the yard's generated placements.
    const drive = new Group(); drive.name = `ReplayDrive${failed}`;
    drive.userData.realvirtual = { NodeId: `replay-drive-${failed}`, Drive: { TargetSpeed: 100 } };
    v.currentModelRoot!.add(drive);
    const drivePath = `${v.registry!.getPathForNode(v.currentModelRoot!)!}/${drive.name}`;
    v.registry!.registerNode(drivePath, drive);
    const driveBefore = drive.userData.realvirtual.Drive.TargetSpeed;
    const sizePath = v.registry!.getPathForNode(root)!;
    const before = doc.document.opCount;
    const geometry = placementGeometry();
    const place = v.structural.place.bind(v.structural);
    let rejectNext = failed;
    const placement = vi.spyOn(v.structural, 'place').mockImplementation(spec => {
      if (rejectNext && spec.name === 'Conveyor_V3') {
        rejectNext = false; return Promise.reject(new Error('test: missing library file'));
      }
      return place(spec);
    });
    const rebuilt = vi.spyOn(plugin.yardPlanning, 'rebuildFromStoredCount');
    try {
      const replayedOps: RvOp[] = [
        { id: `replay-size-${failed}`, ts: 1, schemaV: 1, kind: 'setField', nodePath: sizePath,
          componentType: 'PalletYard', fieldName: 'Size', prev: 2, value: 4 },
        { id: `replay-drive-${failed}`, ts: 2, schemaV: 1, kind: 'setField', nodePath: drivePath,
          componentType: 'Drive', fieldName: 'TargetSpeed', prev: driveBefore, value: 500 },
      ];
      const rebuildEntries = replayedOps.filter(op => op.kind === 'setField'
        && op.componentType === 'PalletYard' && YARD_STRUCTURAL_FIELDS.includes(op.fieldName)).length;
      await doc.document.replayOps(replayedOps);
      await settled();
      // LOP 333: set back to exactly 1 once RvDocument holds busy across a draft replay.
      expect(rebuilt).toHaveBeenCalledTimes(rebuildEntries);
      expect(extras().Size).toBe(4);
      expect(doc.document.opCount).toBe(before + 2);
      expect(drive!.userData.realvirtual.Drive.TargetSpeed).toBe(500);
      expect(plugin.yard.size).toBe(failed ? 2 : 4);
      if (failed) {
        expect(placementGeometry()).toEqual(geometry);
        const problem = getProblems().filter(p => p.code === 'pallet-yard-load-rebuild');
        expect(problem).toHaveLength(1);
        await doc.setFieldAwaited(drivePath, 'Drive', 'TargetSpeed', 600, 500);
        expect(drive!.userData.realvirtual.Drive.TargetSpeed).toBe(600);
        expect(doc.document.opCount).toBe(before + 3);
        expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toEqual(problem);
        rejectNext = true; // The aborted edit retries the unresolved authored Size 4.
        await expect(doc.withTransaction('Abort later Size edit', async () => {
          await doc.setFieldAwaited(sizePath, 'PalletYard', 'Size', 6, 4);
          throw new Error('abort later edit');
        })).rejects.toThrow('abort later edit');
        await plugin.yardPlanning.fieldRebuild;
        // One replayed Size entry plus the retry after the aborted edit.
        expect(rebuilt).toHaveBeenCalledTimes(2);
        expect(extras().Size).toBe(4);
        expect(v.runtime.pauseReasons).toContain('pallet-yard-size-reconcile');
        expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toEqual(problem);
        await doc.undo(); // Drive 600 -> 500
      }
      await doc.undo(); // Drive 500 -> previous value
      await doc.undo(); await settled(); // Size 4 -> 2
      expect(plugin.yard.size).toBe(2);
      expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toEqual([]);
      expect(v.runtime.pauseReasons).not.toContain('pallet-yard-size-reconcile');
    } finally {
      placement.mockRestore(); rebuilt.mockRestore();
      v.registry!.unregisterNode(drivePath, drive); drive.removeFromParent();
    }
  }, 300_000);

  it('a document switch during placement leaves the new baked document and both histories untouched', async () => {
    const oldRoot = root;
    const oldDoc = doc;
    const oldPlanning = plugin.yardPlanning;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const place = v.structural.place.bind(v.structural);
    const placement = vi.spyOn(v.structural, 'place').mockImplementation(spec => {
      if (spec.name === 'Conveyor_V3') {
        entered(); return wait.then(() => { throw new Error('test: outgoing document placement'); });
      }
      return place(spec);
    });
    try {
      await write('Size', 4); await started;
      const pending = oldPlanning.fieldRebuild;
      const authored = structuredClone(oldRoot.userData.realvirtual.PalletYard);
      const history = oldDoc.document.captureHistory();
      await v.loadModel(URL); await v.whenSceneReady();
      root = v.currentModelRoot!.getObjectByName('PalletYardRoot')!;
      doc = scratchAssetDocument(v, 'NewYardFields');
      setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc, documentKey: doc.document,
        setField: (...args) => doc.setFieldAwaited(...args), unsetField: (...args) => doc.unsetField(...args),
        withTransaction: (label, fn) => doc.withTransaction(label, fn) });
      const nextAuthored = structuredClone(extras());
      const nextHistory = doc.document.captureHistory();
      const nextProblems = getProblems();
      const nextHolds = [...v.runtime.pauseReasons];
      release(); await pending;
      expect(oldRoot.userData.realvirtual.PalletYard).toEqual(authored);
      expect(oldDoc.document.captureHistory()).toEqual(history);
      expect(extras()).toEqual(nextAuthored);
      expect(doc.document.captureHistory()).toEqual(nextHistory);
      expect(getProblems()).toEqual(nextProblems);
      expect(v.runtime.pauseReasons).toEqual(nextHolds);
    } finally { release(); placement.mockRestore(); oldDoc.dispose(); }
  }, 300_000);

});
