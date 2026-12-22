// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { DESHMIPlugin } from '../src/plugins/des/hmi/des-hmi-plugin';

function component(path: string, name: string) {
  const effectiveNode = new Group();
  effectiveNode.name = name;
  return { path, effectiveNode, isFailure: true, state: 3 };
}

describe('DES failure outline source (plan-2313, plugins rule 4)', () => {
  let plugin: DESHMIPlugin;
  let components: ReturnType<typeof component>[];
  let faults: { set: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> };
  let signalStore: { set: ReturnType<typeof vi.fn> };
  let kernel: { mode: string; activeExecutor: { instances: () => { adapter: ReturnType<typeof component> }[] } | null };
  let viewer: RVViewer;

  const publish = () => (plugin as unknown as { _publishStates(): void })._publishStates();

  beforeEach(() => {
    components = [component('Plant/AGV', 'AGV')];
    faults = { set: vi.fn(), clear: vi.fn() };
    signalStore = { set: vi.fn() };
    kernel = { mode: 'des', activeExecutor: { instances: () => components.map(adapter => ({ adapter })) } };
    viewer = { simulationKernel: kernel, faults, signalStore } as unknown as RVViewer;
    plugin = new DESHMIPlugin();
    // Public entry used by existing minimal-host tests; no renderer, stats
    // registration, model scan or publishing timer is needed for the diff.
    plugin.ensureViewer(viewer);
  });

  afterEach(() => {
    plugin.dispose();
    vi.restoreAllMocks();
  });

  it('reports a failure once and keeps publishing component state on subsequent ticks', () => {
    const comp = components[0];
    publish();
    publish();
    expect(faults.set).toHaveBeenCalledExactlyOnceWith(comp.path, comp.effectiveNode, 'AGV');
    expect(faults.clear).not.toHaveBeenCalled();
    expect(signalStore.set).toHaveBeenCalledTimes(2);
    expect(signalStore.set).toHaveBeenLastCalledWith('DES:Plant/AGV.state', 3);
  });

  it('labels the fault with the station display name and keeps the original path and node', () => {
    const station = component('Plant/Station', 'Station');
    components = [Object.assign(station, { displayName: 'Test bench 07' })];
    publish();
    publish();
    expect(faults.set).toHaveBeenCalledExactlyOnceWith(station.path, station.effectiveNode, 'Test bench 07');
    expect(signalStore.set).toHaveBeenLastCalledWith('DES:Plant/Station.state', 3);
  });

  it('clears a repaired component once and reports it again on a later failure', () => {
    const comp = components[0];
    publish();
    comp.isFailure = false;
    comp.state = 0;
    publish();
    publish();
    expect(faults.clear).toHaveBeenCalledExactlyOnceWith(comp.path);
    expect(signalStore.set).toHaveBeenLastCalledWith('DES:Plant/AGV.state', 0);
    comp.isFailure = true;
    publish();
    expect(faults.set).toHaveBeenCalledTimes(2);
  });

  it('clears failures when the kernel leaves DES', () => {
    publish();
    kernel.mode = 'simulation';
    publish();
    publish();
    expect(faults.clear).toHaveBeenCalledExactlyOnceWith('Plant/AGV');
    expect(signalStore.set).toHaveBeenCalledTimes(1);
  });

  it('clears failures when the active runner disappears', () => {
    publish();
    kernel.activeExecutor = null;
    publish();
    expect(faults.clear).toHaveBeenCalledExactlyOnceWith('Plant/AGV');
  });

  it('clears on model clear and can report a fault in the next model', () => {
    publish();
    plugin.onModelCleared();
    plugin.onModelCleared();
    expect(faults.clear).toHaveBeenCalledExactlyOnceWith('Plant/AGV');
    publish();
    expect(faults.set).toHaveBeenCalledTimes(2);
  });

  it('releases its failures on dispose before dropping the viewer', () => {
    publish();
    plugin.dispose();
    plugin.dispose();
    expect(faults.clear).toHaveBeenCalledExactlyOnceWith('Plant/AGV');
    publish();
    expect(faults.set).toHaveBeenCalledTimes(1);
  });

  it('handles two failed components and clears only the repaired or removed ones', () => {
    const second = component('Plant/Station', 'Station');
    components.push(second);
    publish();
    expect(faults.set).toHaveBeenCalledTimes(2);
    expect(faults.set).toHaveBeenCalledWith(second.path, second.effectiveNode, 'Station');
    components[0].isFailure = false;
    publish();
    expect(faults.clear).toHaveBeenCalledExactlyOnceWith('Plant/AGV');
    expect(faults.set).toHaveBeenCalledTimes(2);
    components = [];
    publish();
    expect(faults.clear).toHaveBeenCalledTimes(2);
    expect(faults.clear).toHaveBeenLastCalledWith('Plant/Station');
  });

  it('diffs failures even when the host has no signal store', () => {
    Object.assign(viewer, { signalStore: undefined });
    publish();
    expect(faults.set).toHaveBeenCalledTimes(1);
    components[0].isFailure = false;
    publish();
    expect(faults.clear).toHaveBeenCalledExactlyOnceWith('Plant/AGV');
  });

  it('uses the final path segment as the card label when the node is unnamed', () => {
    components[0].effectiveNode.name = '';
    publish();
    expect(faults.set).toHaveBeenCalledExactlyOnceWith('Plant/AGV', components[0].effectiveNode, 'AGV');
  });

  it('tolerates minimal hosts without the faults facade', () => {
    Object.assign(viewer, { faults: undefined });
    expect(publish).not.toThrow();
    components[0].isFailure = false;
    expect(publish).not.toThrow();
    expect(() => plugin.onModelCleared()).not.toThrow();
    expect(() => plugin.dispose()).not.toThrow();
  });
});
