// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2319 §9.3 — SimulationReset: a rising edge of SignalReset resets the
 * simulation exactly once, AFTER the tick, through `sim.reset` with origin
 * `signal`; several requests in one tick are one reset.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { commandRegistry, type ExecutedEvent } from '../src/core/hmi/rv-command-registry';
import { SIMULATION_RESET_FEATURE } from '../src/features/simulation-reset.register';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import {
  DONE, REQUEST, countResets, flush, installTestRuntime, plcWriter, resetComponentsOf, resetFixtureGlb, runtimeOf,
  sameInstances,
} from './helpers/simulation-reset-fixture';

let handle: TestViewerHandle | null = null;
const offs: Array<() => void> = [];
afterEach(() => {
  for (const off of offs.splice(0)) off();
  handle?.dispose(); handle = null;
});

async function loaded(extras: Record<string, unknown> = {}, second?: Record<string, unknown>) {
  handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer;
  const { clock } = installTestRuntime(viewer);
  await viewer.loadModel('reset-cell.glb', { data: await resetFixtureGlb({ extras: { MinInterval: 0, ...extras }, second }) });
  const store = viewer.signalStore!;
  const resets = countResets(viewer); offs.push(resets.off);
  const executed: ExecutedEvent[] = [];
  offs.push(commandRegistry.onExecuted((e) => { if (e.id === 'sim.reset') executed.push(e); }));
  return { viewer, store, plc: plcWriter(store), resets, executed, clock };
}

describe('SimulationReset — one reset per rising edge (§9.3)', () => {
  it('activates the feature with the model and wires both slots', async () => {
    const { viewer } = await loaded();
    expect(viewer.features.isActive(SIMULATION_RESET_FEATURE)).toBe(true);
    const [c] = resetComponentsOf(viewer);
    expect(c.resetAddress).not.toBeNull();
    expect(c.doneAddress).not.toBeNull();
    expect(sameInstances(runtimeOf(viewer)!.instances, [c])).toBe(true);
  });

  it('resets after the tick: MUs gone, drive back at its start pose, origin signal', async () => {
    const { viewer, plc, resets, executed } = await loaded();
    const drive = viewer.drives.find((d: RVDrive) => d.node.name === 'Axis')!;
    expect(drive).toBeDefined();
    drive.currentPosition = 250;
    plc.set(REQUEST, true);
    // Synchronous in the write: nothing happened yet — the reset waits for the microtask.
    expect(resets.count).toBe(0);
    expect(drive.currentPosition).toBe(250);
    await flush();
    expect(resets.count).toBe(1);
    expect(drive.currentPosition).toBe(0);
    expect(viewer.transportManager?.mus.length ?? 0).toBe(0);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({ origin: 'signal', result: { ok: true } });
  });

  it('two requests in the same tick are one reset (two instances, one edge each)', async () => {
    const { viewer, store, plc, resets, executed } = await loaded({}, { MinInterval: 0 });
    const [a, b] = resetComponentsOf(viewer);
    expect(runtimeOf(viewer)!.instances).toHaveLength(2);
    plc.set(REQUEST, true);
    expect(runtimeOf(viewer)!.hasPendingJob).toBe(true);
    await flush();
    expect(resets.count).toBe(1);
    expect(executed).toHaveLength(1);
    // Both requests are fulfilled by that one reset: both pulse.
    expect(runtimeOf(viewer)!.isPulsing(a)).toBe(true);
    expect(runtimeOf(viewer)!.isPulsing(b)).toBe(true);
    expect(store.get(DONE)).toBe(true);
  });

  it('a held true never resets twice; a falling edge alone resets nothing', async () => {
    const { plc, resets } = await loaded();
    plc.set(REQUEST, true);
    await flush();
    expect(resets.count).toBe(1);
    for (let i = 0; i < 3; i++) { plc.set(REQUEST, true); await flush(); }
    expect(resets.count).toBe(1);
    plc.set(REQUEST, false);
    await flush();
    expect(resets.count).toBe(1);
  });

  it('pulses SignalResetDone for DonePulseTime on the continuous tick', async () => {
    const { viewer, store, plc, clock } = await loaded({ DonePulseTime: 0.2 });
    const [c] = resetComponentsOf(viewer);
    plc.set(REQUEST, true);
    await flush();
    expect(store.get(DONE)).toBe(true);
    expect(clock.tickCallbacks).toBe(1);
    clock.tick(0.1);
    expect(store.get(DONE)).toBe(true);
    clock.tick(0.1);
    expect(store.get(DONE)).toBe(false);
    expect(runtimeOf(viewer)!.isPulsing(c)).toBe(false);
    await flush();
    expect(clock.tickCallbacks).toBe(0); // released with the last open pulse
  });

  it.each(['ui', 'mcp'] as const)('sim.reset with origin %s pulses Done while the request stays low', async (origin) => {
    const { viewer, store, resets, clock } = await loaded({ DonePulseTime: 0.2 });
    const [c] = resetComponentsOf(viewer);
    const requestChanges: unknown[] = [];
    offs.push(store.subscribe(REQUEST, (value) => { requestChanges.push(value); }));
    expect(store.get(REQUEST)).toBe(false);
    ensureSimCommandsRegistered();
    expect((await commandRegistry.execute('sim.reset', {}, { origin, viewer })).ok).toBe(true);
    expect(resets.count).toBe(1);
    expect(runtimeOf(viewer)!.isPulsing(c)).toBe(true);
    expect(store.get(DONE)).toBe(true);
    clock.tick(0.19);
    expect(store.get(DONE)).toBe(true);
    clock.tick(0.01);
    expect(store.get(DONE)).toBe(false);
    expect(runtimeOf(viewer)!.isPulsing(c)).toBe(false);
    expect(store.get(REQUEST)).toBe(false);
    expect(requestChanges).toEqual([]);
  });

  it('one of two instances requests a reset: both pulse, including the instance with no request slot', async () => {
    const { viewer, plc, resets, clock } = await loaded({}, { SignalReset: null, MinInterval: 0 });
    const [a, b] = resetComponentsOf(viewer);
    expect(b.resetActive).toBe(false);
    plc.set(REQUEST, true);
    await flush();
    expect(resets.count).toBe(1);
    expect(runtimeOf(viewer)!.isPulsing(a)).toBe(true);
    expect(runtimeOf(viewer)!.isPulsing(b)).toBe(true);
    clock.tick(0.2);
    expect(runtimeOf(viewer)!.isPulsing(a)).toBe(false);
    expect(runtimeOf(viewer)!.isPulsing(b)).toBe(false);
  });
});

describe('SimulationReset — default clock in the real viewer', () => {
  it('ends the Done pulse on the viewer fixed update', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    await viewer.loadModel('reset-default.glb', { data: await resetFixtureGlb({ extras: { MinInterval: 0, DonePulseTime: 0.2 } }) });
    const store = viewer.signalStore!;
    plcWriter(store).set(REQUEST, true);
    await flush();
    const [c] = resetComponentsOf(viewer);
    expect(runtimeOf(viewer)!.isPulsing(c)).toBe(true);
    viewer.setSimulationPaused('test', false);
    const step = (viewer as unknown as { fixedUpdate(dt: number): void }).fixedUpdate.bind(viewer);
    step(0.25);
    expect(store.get(DONE)).toBe(false);
    expect(runtimeOf(viewer)!.isPulsing(c)).toBe(false);
  });
});
