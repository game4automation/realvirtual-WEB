// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { connectModelInputs, connectWriteRefusals, clearConnectWriteRefusals } from '../src/core/hmi/connect-state';
import { resetConnectDocumentLease } from '../src/core/hmi/connect-document-lease';
import { resetConnectWriteSeat, updateConnectWriteSeat } from '../src/core/hmi/connect-write-seat';
import { ConnectPlugin, ConnectStatusPoll } from '../src/plugins/connect-plugin';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';

let plugin: ConnectPlugin;
let viewer: RVViewer;
let store: SignalStore;
function otherSeat() {
  updateConnectWriteSeat({ type: 'write_seat', mine: false, holder: 'browser other', since: '2026-11-13T09:14:00Z', max: 1, used: 1 });
}
/** The observer wiring is a lazy module (plan-2400): wait until it has been loaded and applied. */
async function readOnlyTab() { otherSeat(); await vi.dynamicImportSettled(); }
beforeEach(() => {
  resetConnectWriteSeat(); resetConnectDocumentLease(); clearConnectWriteRefusals();
  store = new SignalStore();
  store.register('Start', 'Machine/Start', false, 'PLCInputBool');
  store.register('Output', 'Machine/Output', false, 'PLCOutputBool');
  store.register('External', '__iface__/External', false, 'PLCInputBool');
  viewer = { signalStore: store, modes: { activeMode: 'hmi' }, loadTrust: { trusted: true }, on: vi.fn(() => () => {}) } as unknown as RVViewer;
  vi.spyOn(ConnectStatusPoll.prototype, 'start').mockImplementation(() => {});
  plugin = new ConnectPlugin();
  vi.spyOn(plugin as unknown as { maybeStartRetries(): void }, 'maybeStartRetries').mockImplementation(() => {});
  plugin.init(viewer);
  connectModelInputs.set({ count: 1 });
  ensureSimCommandsRegistered();
});
afterEach(() => {
  plugin.dispose(); resetConnectWriteSeat(); resetConnectDocumentLease();
  connectModelInputs.set({ count: 0 }); clearConnectWriteRefusals(); vi.restoreAllMocks();
});

describe('plan-2400 explicit refusal sources', () => {
  it('UI and MCP dispatch return the same disabled reason and each report one event', async () => {
    await readOnlyTab();
    const args = { name: 'Start', value: true };
    const enabled = commandRegistry.enabled('signal.setBool', args, viewer);
    expect(enabled).toEqual({ reason: expect.stringContaining('WRITE_SEAT_IN_USE:') });
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
    for (const [index, origin] of (['ui', 'mcp'] as const).entries()) {
      expect(await commandRegistry.execute('signal.setBool', args, { origin, viewer }))
        .toEqual({ ok: false, kind: 'disabled', reason: enabled === true ? '' : enabled.reason });
      expect(connectWriteRefusals.getSnapshot().count).toBe(index + 1);
    }
    expect(store.get('Start')).toBe(false);
  });
  it.each(['hmi', 'mcp', 'debug'] as const)('direct %s writer reports an unchanged model PLC input attempt', async kind => {
    await readOnlyTab(); store.createWriter('operator', kind).set('Start', false);
    expect(connectWriteRefusals.getSnapshot().count).toBe(1);
  });
  it.each(['component', 'behavior', 'replay', 'interface', 'remote', 'sdk', 'plugin'] as const)('cyclic/loading %s writers report no event', async kind => {
    await readOnlyTab(); store.createWriter('cyclic', kind).set('Start', true);
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
  });
  it('excludes PLC outputs and interface-only signals, and reports an operator force', async () => {
    await readOnlyTab(); const writer = store.createWriter('operator', 'hmi');
    writer.set('Output', true); writer.set('External', true);
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
    store.forceSignal('Start', true); store.unforce('Start');
    expect(connectWriteRefusals.getSnapshot().count).toBe(1);
  });
  it('standalone allows the command and has no refusal text or event', async () => {
    const args = { name: 'Start', value: true };
    expect(commandRegistry.enabled('signal.setBool', args, viewer)).toBe(true);
    expect(await commandRegistry.execute('signal.setBool', args, { origin: 'ui', viewer })).toMatchObject({ ok: true });
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
  });
  it('moves the observer to a replacement model store and releases it on disposal', async () => {
    await readOnlyTab();
    vi.spyOn(WebSocketRealtimeInterface.prototype, 'onModelLoaded').mockImplementation(() => {});
    plugin.onModelLoaded({} as never, viewer);
    store.forceSignal('Start', true);
    expect(connectWriteRefusals.getSnapshot().count).toBe(1);
    const next = new SignalStore(); next.register('Next', 'Other/Next', false, 'PLCInputBool');
    plugin.onModelLoaded({} as never, { ...viewer, signalStore: next } as RVViewer);
    // plan-951: the refusal belongs to the old model and is dropped with it; the old store no longer reports.
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
    store.forceSignal('Start', false);
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
    next.forceSignal('Next', true);
    expect(connectWriteRefusals.getSnapshot().count).toBe(1);
    // Disposal tears the model down: its refusal goes with it and the released observer reports nothing more.
    plugin.dispose(); next.forceSignal('Next', false);
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
  });
  it('a tab that turns writable before the wiring module arrives gets no observer', async () => {
    otherSeat();
    updateConnectWriteSeat({ type: 'write_seat', mine: true, max: 1, used: 1 });
    await vi.dynamicImportSettled();
    store.forceSignal('Start', true);
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
    const args = { name: 'Start', value: true };
    await commandRegistry.execute('signal.setBool', args, { origin: 'mcp', viewer });
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
  });
  it('removes observation on ownership, model clear and disposal, including the dispatch subscription', async () => {
    await readOnlyTab(); store.createWriter('operator', 'hmi').set('Start', false);
    expect(connectWriteRefusals.getSnapshot().count).toBe(1);
    updateConnectWriteSeat({ type: 'write_seat', mine: true, max: 1, used: 1 });
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
    store.forceSignal('Start', true);
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
    await readOnlyTab(); plugin.onModelCleared(viewer); store.forceSignal('Start', false);
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
    plugin.dispose(); connectModelInputs.set({ count: 1 });
    expect(commandRegistry.enabled('signal.setBool', { name: 'Start', value: true }, viewer)).toEqual({ reason: expect.stringContaining('WRITE_SEAT_IN_USE:') });
    await commandRegistry.execute('signal.setBool', { name: 'Start', value: true }, { origin: 'mcp', viewer });
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
  });
});
