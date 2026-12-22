// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// PalletYard Size field through the apply service in the continuous kernel.
// in the CONTINUOUS kernel: 2 → 4 → Apply mid-run, ten simulated minutes, at least one
// order at a station of the new modules; back to 2.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createParamApplyService, type ParamApplyViewer } from '../../src/core/params/rv-param-apply';
import type { Object3D } from 'three';
import { devAssetAvailable } from '../fixtures/dev-asset-available';
import { yardConfigOf } from '../../src/plugins/models/PalletYard/yard-runtime';
import { composeYard } from '../../src/plugins/models/PalletYard/yard-compose';
import { loadContinuousYard, type ContinuousYard } from './pallet-yard-continuous-scene';
import { PALLET_YARD_URL } from './pallet-yard-scene-load';

const AVAILABLE = await devAssetAvailable(PALLET_YARD_URL);

describe.skipIf(!AVAILABLE)('PalletYard size in the continuous kernel (plan-681 Phase 3)', () => {
  let y: ContinuousYard;
  const yardRoot = (): Object3D => {
    let hit: Object3D | null = null;
    y.root.traverse((n) => { if (!hit && n.name === 'PalletYardRoot') hit = n; });
    return hit!;
  };
  const placementIds = (): string[] => yardRoot().children
    .filter((c) => !!(c.userData?.realvirtual as Record<string, unknown> | undefined)?.AssetReference)
    .map((c) => c.name).sort();

  beforeAll(async () => {
    y = await loadContinuousYard({
      plugin: true,
    });
    y.runTo(60);
  }, 240_000);
  afterAll(() => { y?.dispose(); });

  it('2 → 4 mid-run: rebuilt, restarted, a new station serves an order within 10 min', async () => {
    const r = await createParamApplyService({ viewer: y.viewer as unknown as ParamApplyViewer,
      documentLoadId: () => 'yard-continuous', signal: () => new AbortController().signal,
    }).apply([{ address: y.viewer.registry!.getAddressForNode(yardRoot())!, component: 'PalletYard', field: 'Size', op: 'set', value: 4 }], { origin: 'variant' });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    y.tick(2);                                  // simulation-start → the plugin binds the rebuilt yard
    expect(placementIds()).toEqual(composeYard(4).placements.map((p) => p.id).sort());
    expect(y.rt.vehicleIds).toEqual(composeYard(4).vehicles.map((v) => v.id));
    expect(y.now()).toBeLessThan(1);
    y.runTo(600);
    expect(y.rt.jobLog.some((j) => /:(pick|retrieve):A[34]>|>(V[34]|P(7|8|9|1[0-2]))$/.test(j)), y.rt.jobLog.join(' ')).toBe(true);
  }, 480_000);

  it('4 → 2: back to the document size, the yard runs on', async () => {
    const r = await createParamApplyService({ viewer: y.viewer as unknown as ParamApplyViewer,
      documentLoadId: () => 'yard-continuous', signal: () => new AbortController().signal,
    }).apply([{ address: y.viewer.registry!.getAddressForNode(yardRoot())!, component: 'PalletYard', field: 'Size', op: 'set', value: 2 }], { origin: 'variant' });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    y.tick(2);
    expect(placementIds()).toEqual(composeYard(2).placements.map((p) => p.id).sort());
    expect(y.rt.vehicleIds).toEqual(composeYard(2).vehicles.map((v) => v.id));
    y.runTo(300);
    expect(y.rt.counters.picks).toBeGreaterThan(0);
  }, 480_000);
  it('reset reconciles actual runtime config after a live edit back to the bind value without a flush', () => {
    const node = yardRoot();
    const path = y.viewer.registry!.getPathForNode(node)!;
    const write = (value: number) => {
      node.userData.realvirtual.PalletYard.BatteryThreshold = value;
      y.viewer.emit('component-field-changed', { nodePath: path, componentType: 'PalletYard', fieldName: 'BatteryThreshold' });
    };
    expect(yardConfigOf(y.rt).battery.threshold).toBe(30);
    write(25); y.tick(2);
    const old = y.rt;
    expect(yardConfigOf(old).battery.threshold).toBe(25);
    write(30);
    expect(old.pendingScheduleNow).toBeGreaterThan(0);
    y.viewer.resetSimulation(); y.tick(2);
    expect(yardConfigOf(y.rt).battery.threshold).toBe(30);
    expect(y.rt.pendingScheduleNow).toBe(0);
    y.tick(3);
    expect(yardConfigOf(y.rt).battery.threshold).toBe(30);
    const kept = y.rt;
    write(30); // A pending no-op is superseded by the matching authored config.
    expect(kept.pendingScheduleNow).toBeGreaterThan(0);
    y.viewer.resetSimulation(); y.tick(2);
    expect(y.rt).toBe(kept);
    expect(yardConfigOf(kept).battery.threshold).toBe(30);
    expect(kept.pendingScheduleNow).toBe(0);
  });

  it('station-only and scalar reset variants reach the continuous runtime without rebuilding', async () => {
    const service = createParamApplyService({ viewer: y.viewer as unknown as ParamApplyViewer,
      documentLoadId: () => 'yard-continuous', signal: () => new AbortController().signal });
    const address = y.viewer.registry!.getAddressForNode(yardRoot())!;
    const before = placementIds();
    const result = await service.apply([
      { address, component: 'PalletYard', field: 'StationRatePerHour.A1', op: 'set', value: 80 },
      { address, component: 'PalletYard', field: 'StationActive.V2', op: 'set', value: false },
    ], { origin: 'variant' });
    expect(result.ok, JSON.stringify(result)).toBe(true); y.tick(2);
    expect(yardConfigOf(y.rt).production.intervalPerOutput?.[0]).toBe(45);
    expect(yardConfigOf(y.rt).stations.some(s => s.id === 'V2')).toBe(false);
    expect(placementIds()).toEqual(before);
    expect((await service.apply([{ address, component: 'PalletYard', field: 'SlotsPerModule', op: 'set', value: 1 }], { origin: 'variant' })).ok).toBe(true);
    y.tick(2);
    expect(yardConfigOf(y.rt).stations.filter(s => s.kind === 'buffer')).toHaveLength(2);
    expect(placementIds()).toEqual(before);
    y.runTo(300);
    expect(y.rt.counters.picks).toBeGreaterThan(0);
  }, 240_000);

  it('queued effects belong to their run across mode changes, document changes and dispose', async () => {
    const queue = (value: number) => {
      const node = y.viewer.currentModelRoot!.getObjectByName('PalletYardRoot')!;
      node.userData.realvirtual.PalletYard.BatteryThreshold = value;
      y.viewer.emit('component-field-changed', { nodePath: y.viewer.registry!.getPathForNode(node)!,
        componentType: 'PalletYard', fieldName: 'BatteryThreshold' });
      expect(y.rt.pendingScheduleNow).toBeGreaterThan(0);
    };
    for (const [mode, value] of [['des', 26], ['continuous', 27]] as const) {
      const old = y.rt;
      queue(value);
      y.viewer.simulationKernel!.setMode(mode); await Promise.resolve();
      y.viewer.resetSimulation(); y.tick(2);
      expect(y.rt).not.toBe(old);
      expect(yardConfigOf(y.rt).battery.threshold).toBe(value);
      expect(yardConfigOf(old).battery.threshold).not.toBe(value);
    }
    queue(28);
    const old = y.rt;
    await y.viewer.loadModel(PALLET_YARD_URL); await y.viewer.whenSceneReady(); await Promise.resolve();
    y.viewer.resetSimulation(); y.tick(2);
    expect(y.rt).not.toBe(old);
    expect(yardConfigOf(y.rt).battery.threshold).toBe(30);
    expect(yardConfigOf(old).battery.threshold).toBe(27);
    queue(29);
    const disposed = y.rt;
    y.plugin!.dispose();
    disposed.frame();
    expect(yardConfigOf(disposed).battery.threshold).toBe(30);
  }, 300_000);

});
