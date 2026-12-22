// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { YardPlanning } from '../../src/plugins/models/PalletYard/yard-planning';
import { defaultVehiclesFor, maxVehiclesFor } from '../../src/plugins/models/PalletYard/yard-compose';
import { clearAllProblems, getProblems } from '../../src/core/hmi/problems-store';
import type { PlantParameterContext } from '../../src/core/fleet/define-plant-plugin';
import type { StatsSectionSpec } from '../../src/core/stats/rv-stats-registry';
import type { StructuralResetContext } from '../../src/core/planning/rv-planning-params';

const mocks = vi.hoisted(() => ({ materialize: vi.fn(), learn: vi.fn(() => new Map()), live: vi.fn() }));
vi.mock('../../src/plugins/models/PalletYard/yard-runtime', () => ({
  scheduleYardFieldChange: mocks.live, SIZE_RECONCILE_PAUSE_REASON: 'pallet-yard-size-reconcile',
}));
vi.mock('../../src/plugins/models/PalletYard/yard-materialize', () => ({
  learnYardTemplates: mocks.learn,
  materializeYard: mocks.materialize,
  findYardNode: (root: Group, name: string) => root.getObjectByName(name),
}));
const active: YardPlanning[] = [];
afterEach(() => { for (const planning of active.splice(0)) planning.dispose(); vi.clearAllMocks(); clearAllProblems(); });
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function fixture() {
  const log: string[] = [];
  const root = new Group(); root.name = 'PalletYardRoot';
  root.userData.realvirtual = { PalletYard: { Size: 2 } };
  let ready!: () => void;
  const sceneReady = new Promise<void>(r => { ready = r; });
  const registry = { list: () => [], reconcileStructure: vi.fn(async () => ({ ok: true })) };
  type FieldChange = { nodePath: string; componentType: string; fieldName: string };
  const fields = new Set<(event: FieldChange) => void>();
  const off = vi.fn(() => fields.clear());
  const offStats = vi.fn();
  const viewer = {
    currentModelRoot: root, documentOpenId: 1,
    stats: { register: vi.fn((_spec: StatsSectionSpec) => offStats) },
    simTime: 12, planning: { registry },
    registry: { getNode: (path: string) => path === root.name ? root : null },
    on: vi.fn((event: string, fn: (event: FieldChange) => void) => {
      if (event === 'component-field-changed') fields.add(fn);
      return off;
    }),
    setSimulationPaused: vi.fn((_reason, paused) => log.push(paused ? 'hold' : 'release')),
    whenSceneReady: () => sceneReady, placements: { whenMaterialized: async () => {} },
    structuralEdit: vi.fn(async (fn: () => Promise<void>) => fn()),
  };
  const ctx = { root, viewer, planning: null, runtime: null,
    prepareUnbind: () => log.push('prepare-unbind'), reconfigure: vi.fn(),
  } as unknown as PlantParameterContext;
  const reset: StructuralResetContext & PlantParameterContext = {
    ...ctx, documentLoadId: 'doc', signal: new AbortController().signal, awaitPlacements: async () => {},
  };
  const planning = new YardPlanning(); active.push(planning);
  mocks.materialize.mockImplementation(async (_viewer, _root, yard) => {
    log.push(`materialize:${yard.size}:${yard.counts.vehicles}`);
    return { pathsReplaced: true };
  });
  const edit = async (fieldName: string, value: number) => {
    root.userData.realvirtual.PalletYard = { ...root.userData.realvirtual.PalletYard, [fieldName]: value };
    for (const fn of fields) fn({ nodePath: root.name, componentType: 'PalletYard', fieldName });
    await settle();
  };
  return { root, ctx, reset, planning, registry, viewer, ready, log, off, offStats, edit };
}

function sourcePlacements(root: Group): void {
  for (const name of ['Conveyor_A1', 'Conveyor_A2', 'Stapler_1', 'Stapler_2', 'Stapler_3']) {
    const reference = new Group(); reference.name = name;
    reference.userData.realvirtual = { AssetReference: {} }; root.add(reference);
  }
}

describe('extracted yard planning', () => {
  it('learns the component fields without declaring planning parameters', () => {
    const f = fixture(); f.planning.adoptDocument(f.root, f.ctx);
    expect(f.planning.docSize).toBe(2);
    expect(mocks.learn).toHaveBeenCalledWith(f.root, f.planning.yard);
    expect('declare' in f.planning).toBe(false);
    expect(f.log).toEqual([]);
  });

  it('keeps the existing Statistics rows without a planning owner and releases them on dispose', () => {
    const f = fixture(); f.planning.adoptDocument(f.root, f.ctx);
    expect(f.viewer.stats.register).toHaveBeenCalledTimes(1);
    const section = f.viewer.stats.register.mock.calls[0][0];
    expect(section).toMatchObject({ id: 'planning.kpis:palletYard', title: 'PalletYard' });
    expect(section.rows!().map(row => [row.key, row.value])).toEqual([
      ['kpi.shippedPerHour', null], ['kpi.bufferPeak', null], ['kpi.blockedTakts', null], ['kpi.meanOrderSec', null],
    ]);
    Object.assign(f.ctx, { runtime: { counters: { delivered: 10, bufferPeak: 3, blockedTakts: 2 }, simSeconds: 1800 } });
    expect(section.rows!().map(row => row.value)).toEqual([20, 3, 2, null]);
    f.planning.dispose();
    expect(f.offStats).toHaveBeenCalledTimes(1);
  });

  it('releases the owner before a component-driven materialization', async () => {
    const f = fixture(); f.planning.adoptDocument(f.root, f.ctx);
    await f.planning.rebuildYard(2, 5, f.reset);
    expect(f.log).toEqual(['prepare-unbind', 'materialize:2:5']);
    expect(f.planning.docVehicles).toBe(5);
    expect(f.planning.yard.counts.vehicles).toBe(5);
  });

  it('applies live root and station field changes with their schema defaults', async () => {
    const f = fixture(); f.planning.adoptDocument(f.root, f.ctx);
    const runtime = { clock: { now: () => 12 } };
    Object.assign(f.ctx, { runtime });
    await f.edit('BatteryThreshold', 25);
    expect(mocks.live).toHaveBeenLastCalledWith(runtime, 'BatteryThreshold', 25);
    await f.edit('StationRatePerHour.A1', 65);
    expect(mocks.live).toHaveBeenLastCalledWith(runtime, 'StationRatePerHour.A1', 65);
    await f.edit('StationRatePerHour.A1', NaN);
    expect(mocks.live).toHaveBeenLastCalledWith(runtime, 'StationRatePerHour.A1', 40);
    expect(mocks.materialize).not.toHaveBeenCalled();
  });

  it.each([
    { size: 4, count: undefined, expected: defaultVehiclesFor(4), rebuilds: 1 },
    { size: 4, count: maxVehiclesFor(2) + 1, expected: maxVehiclesFor(2) + 1, rebuilds: 1 },
    { size: 4, count: maxVehiclesFor(4) + 1, expected: defaultVehiclesFor(4), rebuilds: 1 },
    { size: 2, count: maxVehiclesFor(2) + 1, expected: defaultVehiclesFor(2), rebuilds: 0 },
  ])('loads stored Size $size / VehicleCount $count from fields after scene readiness', async ({ size, count, expected, rebuilds }) => {
    const f = fixture();
    Object.assign(f.viewer, { planning: null });
    f.root.userData.realvirtual.PalletYard.Size = size;
    if (count !== undefined) f.root.userData.realvirtual.PalletYard.VehicleCount = count;
    sourcePlacements(f.root);
    f.planning.adoptDocument(f.root, f.ctx);
    expect(f.planning.docSize).toBe(size);
    expect(mocks.learn).toHaveBeenCalledWith(f.root, expect.objectContaining({ size: 2 }));
    expect(mocks.materialize).not.toHaveBeenCalled();
    f.ready(); await settle();
    expect(f.viewer.structuralEdit).toHaveBeenCalledTimes(rebuilds);
    expect(f.planning.yard.size).toBe(size);
    expect(f.planning.yard.counts.vehicles).toBe(expected);
    expect(f.planning.currentConfig().vehicles).toHaveLength(expected);
    expect(f.root.userData.realvirtual.PalletYard.Size).toBe(size);
    expect(f.root.userData.realvirtual.PalletYard.VehicleCount).toBe(count);
    if (rebuilds) expect(f.log.at(-1)).toBe('release');
  });

  it('cancels stored-field load reconciliation when its document is disposed', async () => {
    const f = fixture();
    f.root.userData.realvirtual.PalletYard.Size = 4;
    sourcePlacements(f.root);
    f.planning.adoptDocument(f.root, f.ctx);
    f.planning.dispose(); f.ready(); await settle();
    expect(mocks.materialize).not.toHaveBeenCalled();
    expect(f.viewer.structuralEdit).not.toHaveBeenCalled();
    expect(f.log).toEqual(['hold', 'release']);
  });

  it('a failed stored-field load preserves authored values and holds until a successful retry', async () => {
    const f = fixture();
    const count = maxVehiclesFor(2) + 1;
    f.root.userData.realvirtual.PalletYard = { Size: 4, VehicleCount: count };
    sourcePlacements(f.root);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let geometrySize = 2;
      mocks.materialize.mockImplementation(async (_viewer, _root, yard) => {
        geometrySize = yard.size;
        f.log.push(`geometry:${yard.size}`);
        if (yard.size === 4) throw new Error('partially replaced geometry');
        return { pathsReplaced: true };
      });
      f.planning.adoptDocument(f.root, f.ctx); f.ready(); await settle();
      expect(f.root.userData.realvirtual.PalletYard).toEqual({ Size: 4, VehicleCount: count });
      expect(f.log.at(-1)).toBe('hold');
      expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toHaveLength(1);
      expect(f.planning.yard.size).toBe(2);
      expect(geometrySize).toBe(2);
      expect(mocks.materialize.mock.calls.map(call => call[2].size)).toEqual([4, 2]);
      expect(f.planning.currentConfig().vehicles).toHaveLength(defaultVehiclesFor(2));
      expect(f.planning.currentConfig().stations.filter(s => s.kind === 'pick')).toHaveLength(2);
      mocks.materialize.mockImplementation(async (_viewer, _root, yard) => {
        geometrySize = yard.size; return { pathsReplaced: true };
      });
      await f.planning.rebuildFromStoredCount(f.reset);
      expect(f.planning.yard.size).toBe(4);
      expect(f.planning.currentConfig().vehicles).toHaveLength(count);
      expect(f.log.at(-1)).toBe('release');
      expect(getProblems().filter(p => p.code === 'pallet-yard-load-rebuild')).toEqual([]);
    } finally { warning.mockRestore(); }
  });

  it('rebuilds from the written Size field', async () => {
    const f = fixture(); f.planning.adoptDocument(f.root, f.ctx);
    f.root.userData.realvirtual.PalletYard.Size = 4;
    await f.planning.rebuildFromStoredCount(f.reset);
    expect(mocks.materialize.mock.calls.map(call => call[2].size)).toEqual([4]);
    expect(f.planning.yard.size).toBe(4);
  });

  it('keeps an unrecoverable load on hold with one problem until a successful retry', async () => {
    const f = fixture();
    f.root.userData.realvirtual.PalletYard.Size = 4;
    sourcePlacements(f.root);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mocks.materialize.mockRejectedValueOnce(new Error('partial materialization'))
        .mockRejectedValueOnce(new Error('restoration failed'));
      f.planning.adoptDocument(f.root, f.ctx); f.ready(); await settle();
      expect(f.log.at(-1)).not.toBe('release');
      const problems = () => getProblems().filter(p => p.code === 'pallet-yard-load-rebuild');
      expect(problems()).toHaveLength(1);
      expect(problems()[0].action?.commandId).toBe('palletYard.retryRebuild');
      await f.planning.reconcileStoredFields();
      expect(f.planning.yard.size).toBe(4);
      expect(f.planning.currentConfig().vehicles).toHaveLength(defaultVehiclesFor(4));
      expect(f.log.at(-1)).toBe('release');
      expect(problems()).toEqual([]);
    } finally { warning.mockRestore(); }
  });

  it('retries a half-built structure when the field returns to its original size', async () => {
    const f = fixture(); f.planning.adoptDocument(f.root, f.ctx);
    f.root.userData.realvirtual.PalletYard.Size = 4;
    mocks.materialize.mockRejectedValueOnce(new Error('half-built'));
    await expect(f.planning.rebuildFromStoredCount(f.reset)).rejects.toThrow('half-built');
    f.root.userData.realvirtual.PalletYard.Size = 2;
    await f.planning.rebuildFromStoredCount(f.reset);
    expect(mocks.materialize.mock.calls.map(call => call[2].size)).toEqual([4, 2]);
  });
});

describe('saved legacy PalletYard values', () => {
  it('reports one count-only info entry for active and inactive scenarios, preserves data, and clears on dispose', () => {
    const f = fixture();
    const block = { version: 1, active: 'Basis', scenarios: {
      Basis: { 'palletYard.size': 4 },
      Other: { 'palletYard.size': 8, 'palletYard.production.A99.ratePerHour': 75 },
    } };
    f.root.userData.realvirtual.PlanningScenarios = block;
    const before = JSON.stringify(f.root.userData);
    f.planning.adoptDocument(f.root, f.ctx);
    expect(f.planning.yard.size).toBe(2);
    const notices = getProblems().filter(p => p.code === 'pallet-yard-legacy-planning');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ severity: 'info', detail: expect.stringContaining('2 saved planning values') });
    expect(notices[0].detail).not.toContain('palletYard.');
    expect(JSON.stringify(f.root.userData)).toBe(before);
    f.planning.dispose();
    expect(getProblems().filter(p => p.code === 'pallet-yard-legacy-planning')).toEqual([]);
  });

  it('offers no legacy notice for a document using fields only', () => {
    const f = fixture(); f.planning.adoptDocument(f.root, f.ctx);
    expect(getProblems().filter(p => p.code === 'pallet-yard-legacy-planning')).toEqual([]);
  });
});
