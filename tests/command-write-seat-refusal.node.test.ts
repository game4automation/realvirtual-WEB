// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { RVDrive } from '../src/core/engine/rv-drive';
import type { RVViewer } from '../src/core/rv-viewer';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { acquireRunLease } from '../src/core/hmi/rv-run-lease';
import { connectModelInputs, clearConnectWriteRefusals } from '../src/core/hmi/connect-state';
import { resetConnectDocumentLease } from '../src/core/hmi/connect-document-lease';
import { updateConnectWriteSeat, resetConnectWriteSeat } from '../src/core/hmi/connect-write-seat';
import { connectWriteSeatRefusal } from '../src/core/hmi/connect-write-seat-refusal';
import { createSimCommandDescriptors } from '../src/plugins/sim-controller/sim-commands';
import { ConnectionModeController } from '../src/core/engine/rv-connection-mode';

const gateway = vi.hoisted(() => ({ state: 'connected', serverUrl: 'http://seat.test:5100', gatewayUnreachable: false }));
vi.mock('../src/core/hmi/connect-store', async original => ({
  ...await original<typeof import('../src/core/hmi/connect-store')>(), getConnectSnapshot: () => gateway,
}));

let registry: CommandRegistry;
let viewer: RVViewer;
const since = '2026-11-13T09:14:00Z';
function otherSeat() {
  updateConnectWriteSeat({ type: 'write_seat', mine: false, holder: 'browser other', since, max: 1, used: 1 });
}
beforeEach(async () => {
  resetConnectWriteSeat(); resetConnectDocumentLease(); clearConnectWriteRefusals();
  connectModelInputs.set({ count: 1 });
  const store = new SignalStore();
  store.register('Start', 'Machine/Start', false, 'PLCInputBool');
  store.register('Speed', 'Machine/Speed', 0, 'PLCInputFloat');
  store.register('Text', 'Machine/Text', '', 'PLCInputText');
  const root = new Object3D(); root.name = 'Machine';
  const node = new Object3D(); node.name = 'Drive'; root.add(node);
  const nodes = new NodeRegistry(); nodes.registerNode('Machine', root); nodes.registerNode('Machine/Drive', node);
  const drive = new RVDrive(node); drive.initDrive();
  nodes.register('Drive', 'Machine/Drive', drive);
  viewer = { signalStore: store, registry: nodes, runtime: { isAttached: true }, modes: { activeMode: 'hmi' } } as unknown as RVViewer;
  registry = new CommandRegistry();
  for (const descriptor of createSimCommandDescriptors()) registry.register(descriptor);
  await registry.preload(['signal.setText']);
});
afterEach(() => { resetConnectWriteSeat(); resetConnectDocumentLease(); connectModelInputs.set({ count: 0 }); clearConnectWriteRefusals(); });

const writes = [
  ['signal.setBool', { name: 'Start', value: true }],
  ['signal.setFloat', { name: 'Speed', value: 1 }],
  ['signal.setText', { name: 'Text', value: 'Run' }],
  ['drive.jog', { name: 'Machine/Drive', forward: true }],
  ['drive.stop', { name: 'Machine/Drive' }],
] as const;

describe('command CONNECT write seat refusal', () => {
  it.each(writes)('%s has identical UI enablement and UI/MCP dispatch refusals', async (id, args) => {
    otherSeat();
    const time = new Date(since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const reason = `WRITE_SEAT_IN_USE: This tab is read-only. The CONNECT write seat is held by browser other since ${time}.`;
    expect(registry.enabled(id, args, viewer)).toEqual({ reason });
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await registry.execute(id, args, { origin, viewer })).toEqual({ ok: false, kind: 'disabled', reason });
    }
    expect(viewer.signalStore!.get('Start')).toBe(false);
  });
  it.each(writes)('%s remains allowed in a standalone tab, with our seat or without model PLC inputs', (id, args) => {
    expect(registry.enabled(id, args, viewer)).toBe(true);
    updateConnectWriteSeat({ type: 'write_seat', mine: true, max: 1, used: 1 });
    expect(registry.enabled(id, args, viewer)).toBe(true);
    otherSeat(); connectModelInputs.set({ count: 0 });
    expect(registry.enabled(id, args, viewer)).toBe(true);
  });
  it('checks the existing run lease first and leaves simulation controls independent of the seat', () => {
    otherSeat();
    expect(registry.enabled('sim.playPause', {}, viewer)).toBe(true);
    expect(registry.enabled('sim.reset', {}, viewer)).toBe(true);
    const lease = acquireRunLease('document', 'experiment')!;
    try { expect(registry.enabled('signal.setBool', { name: 'Start', value: true }, viewer)).toEqual({ reason: 'experiment-running' }); }
    finally { lease.release(); }
  });
  // The Simulation / PLC switch decides who drives the plant, so it is the one simulation control
  // that needs the seat. Reading the mode stays open to every tab.
  it('sim.setConnectionMode refuses in a read-only tab for UI and MCP alike, and reading the mode stays allowed', async () => {
    let state: 'Connected' | 'Disconnected' = 'Disconnected';
    const mode = new ConnectionModeController({
      get connectionState() { return state; },
      setConnectionState: (s: 'Connected' | 'Disconnected') => { state = s; },
    });
    const v = { ...viewer, connectionMode: mode } as unknown as RVViewer;
    expect(registry.enabled('sim.setConnectionMode', { mode: 'PLC' }, v)).toBe(true);
    otherSeat();
    const time = new Date(since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const reason = `WRITE_SEAT_IN_USE: This tab is read-only. The CONNECT write seat is held by browser other since ${time}.`;
    expect(registry.enabled('sim.setConnectionMode', { mode: 'PLC' }, v)).toEqual({ reason });
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await registry.execute('sim.setConnectionMode', { mode: 'PLC' }, { origin, viewer: v })).toEqual({ ok: false, kind: 'disabled', reason });
    }
    expect(mode.state.mode).toBe('Simulation');
    expect(registry.enabled('sim.connectionMode', {}, v)).toBe(true);
    // With our own seat the switch works again.
    updateConnectWriteSeat({ type: 'write_seat', mine: true, max: 1, used: 1 });
    expect(await registry.execute('sim.setConnectionMode', { mode: 'PLC' }, { origin: 'mcp', viewer: v })).toMatchObject({ ok: true });
    expect(mode.state.mode).toBe('PLC');
  });
  it('names the missing seat when CONNECT has no holder attribution', () => {
    updateConnectWriteSeat({ type: 'write_seat', mine: false, max: 1, used: 0 });
    expect(connectWriteSeatRefusal()).toBe('WRITE_SEAT_IN_USE: This tab is read-only. It does not hold the CONNECT write seat.');
  });
  // plan-2400 O6: the response-time probe writes a PLC output as a measurement.
  it('connect.loopProbe.run refuses in a read-only tab with the same text, and runs standalone', async () => {
    const { loopProbeRunImpl } = await import('../src/core/hmi/connect-loop-probe');
    const probe = { outSignal: 'Probe_Out', inSignal: 'Probe_In' };
    const ctx = { viewer } as never;
    expect(loopProbeRunImpl.enabled(ctx, probe)).toBe(true);
    otherSeat();
    expect(loopProbeRunImpl.enabled(ctx, probe)).toEqual({ reason: connectWriteSeatRefusal() });
    expect(connectWriteSeatRefusal()).toMatch(/^WRITE_SEAT_IN_USE: /);
    connectModelInputs.set({ count: 0 });
    expect(loopProbeRunImpl.enabled(ctx, probe)).toBe(true);
  });
  it('also guards the descriptor implementation branch', async () => {
    otherSeat();
    for (const descriptor of createSimCommandDescriptors().filter(d => writes.some(([id]) => id === d.id))) {
      const impl = await descriptor.impl();
      expect(impl!.enabled({ viewer } as never, {} as never)).toEqual({ reason: connectWriteSeatRefusal() });
    }
  });
});
