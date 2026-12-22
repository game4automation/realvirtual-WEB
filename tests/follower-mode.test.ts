// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { _resetFollowerBootForTests, createFollowerMode } from '../src/core/engine/rv-follower-flag';
import { FollowerMode, MULTIUSER_WRITER_ID } from '../src/core/engine/rv-follower-mode';
import { isRemoteOwnershipActive, resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SimulationController } from '../src/core/viewer/rv-viewer-simulation';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { followerFixture } from './helpers/follower-fixture';

beforeEach(() => { _resetFollowerBootForTests(true); });
const modes: FollowerMode[] = [];
function fixture() { const f = followerFixture(); modes.push(f.mode); return f; }
afterEach(() => { for (const mode of modes.splice(0)) mode.dispose(); resetSlotAuthority(); _resetFollowerBootForTests(null); vi.restoreAllMocks(); });

describe('FollowerMode', () => {
  it('unit: blocks fixed-update kernel hooks for 120 ticks without writes or drive movement', () => {
    const { host, store, drive } = fixture();
    const writer = store.createWriter('component:tick-spy', 'component');
    const early = vi.fn(() => writer.set('Run', true));
    const tick = vi.fn(() => drive.update(1 / 60));
    const callbacks = vi.fn(() => writer.set('Run', true));
    // This isolates the fixed-update dispatch guard. DES execution outside
    // fixedUpdate requires separate tests through the real runner.
    const view = {
      ...host, followerMode: createFollowerMode(), logicRunState: 'active', _simTime: 0,
      _getKernel: () => ({ earlyTick: early, tick, lateTick: callbacks }),
      _snapshotPrePlugins: () => [], _snapshotPostPlugins: () => [],
      _runTickCallbacks: callbacks, emit: vi.fn(), _pushRenderBackendDriveValue: vi.fn(),
    } as unknown as RVViewer;
    const simulation = new SimulationController(view);
    const writes = vi.spyOn(store, '_setFromWriter');
    const before = drive.currentPosition;
    for (let i = 0; i < 120; i++) simulation.fixedUpdate(1 / 60);
    expect(early).not.toHaveBeenCalled();
    expect(tick).not.toHaveBeenCalled();
    expect(callbacks).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(drive.currentPosition).toBe(before);
    expect(simulation.fixedStepCount).toBe(0);
  });

  it('drops raw, path, batch, force and callback writers and warns once per identity', () => {
    const { store, mode } = fixture();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mode.enter();
    const foreign = store.createWriter('callback:test', 'behavior');
    const remote = store.createWriter(MULTIUSER_WRITER_ID, 'remote');
    store.subscribe('Run', () => foreign.set('Run', false));
    for (let i = 0; i < 120; i++) {
      foreign.set('Run', true); foreign.setByPath('Cell/Run', true); foreign.setMany({ Run: true });
    }
    expect(store.get('Run')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    remote.set('Run', true);
    expect(store.get('Run')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    store.set('Run', false); store.setByPath('Cell/Run', false); store.setMany({ Run: false });
    store.forceSignal('Run', false);
    expect(store.get('Run')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(3);
    remote.setMany({ Run: false });
    remote.setByPath('Cell/Run', true);
    expect(store.get('Run')).toBe(true);
  });

  it('replicates the leader value even over a pre-existing local force', () => {
    const { store, mode } = fixture();
    store.forceSignal('Run', false);
    mode.enter();
    store.createWriter(MULTIUSER_WRITER_ID, 'remote').setMany({ Run: true });
    expect(store.get('Run')).toBe(true);
    expect(store.isForced('Run')).toBe(true);
    expect(store.getForcedValue('Run')).toBe(false);
  });

  it('refuses Play, Pause and Reset through commands and the viewer API with FOLLOWER_MODE', async () => {
    const { host } = fixture();
    const view = { ...host, followerMode: createFollowerMode() } as unknown as RVViewer;
    const registry = new CommandRegistry(); ensureSimCommandsRegistered(registry);
    for (const [id, args] of [['sim.playPause', { paused: false }], ['sim.playPause', { paused: true }], ['sim.reset', {}]] as const) {
      expect(await registry.execute(id, args, { origin: 'mcp', viewer: view })).toMatchObject({
        ok: false, kind: 'disabled', details: { code: 'FOLLOWER_MODE' },
      });
    }
    const simulation = new SimulationController(view);
    expect(() => simulation.resetSimulation()).toThrow(expect.objectContaining({ code: 'FOLLOWER_MODE' }));
    expect(() => simulation.setSimulationPaused('user', false)).toThrow(expect.objectContaining({ code: 'FOLLOWER_MODE' }));
  });

  it('reasserts late model services and retains authority and write gates on model clear', () => {
    const { host, mode, drive } = fixture();
    const restore = vi.fn();
    const offRestore = mode.registerRestoreHook(restore);
    const ownership = vi.spyOn(drive, 'onOwnershipChanged');
    mode.enter(); mode.enter(); mode.reassert();
    expect(ownership).toHaveBeenCalledTimes(1);
    expect(drive.isOwner).toBe(false);
    expect(host.transportManager.stopperPushEnabled).toBe(false);
    expect(host.transportManager.preplacedActivationBlocked).toBe(true);
    const source = { isOwner: true } as (typeof host.transportManager.sources)[number];
    const sink = { isOwner: true } as (typeof host.transportManager.sinks)[number];
    const zone = { isOwner: true } as (typeof host.transportManager.zones extends Set<infer T> ? T : never);
    host.transportManager.sources.push(source); host.transportManager.sinks.push(sink); host.transportManager.zones.add(zone);
    mode.reassert();
    expect([source.isOwner, sink.isOwner, zone.isOwner]).toEqual([false, false, false]);
    const oldStore = host.signalStore;
    mode.clearModel(); resetSlotAuthority();
    host.signalStore = new SignalStore();
    mode.reassert();
    expect(mode.active).toBe(true);
    expect(isRemoteOwnershipActive()).toBe(true);
    expect(oldStore.isWriteAllowed({ writerId: 'local', writerKind: 'plugin' })).toBe(false);
    expect(host.signalStore.isWriteAllowed({ writerId: 'local', writerKind: 'plugin' })).toBe(false);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(drive.isOwner).toBe(false);
    expect(host.transportManager.stopperPushEnabled).toBe(false);
    expect(host.transportManager.preplacedActivationBlocked).toBe(true);
    expect([source.isOwner, sink.isOwner, zone.isOwner]).toEqual([false, false, false]);
    offRestore();
  });
});
