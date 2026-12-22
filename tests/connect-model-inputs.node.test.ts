// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sockets = vi.hoisted(() => [] as Array<{
  connect: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  setDocumentLeaseGate: ReturnType<typeof vi.fn>;
}>);

// Keep the real counter store; replace the gateway boundary, never its updates.
vi.mock('../src/core/hmi/connect-state', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-state')>();
  return { ...actual, getConnectSnapshot: () => ({ ...actual.getConnectSnapshot(), state: 'connected' }) };
});
vi.mock('../src/core/hmi/connect-file-sync', () => ({ syncConnectFileToContext: vi.fn() }));
vi.mock('../src/interfaces/websocket-realtime-interface', () => ({
  WebSocketRealtimeInterface: class {
    setProviderProvenanceEnabled = vi.fn();
    onModelLoaded = vi.fn();
    connect = vi.fn(async () => {});
    disconnect = vi.fn();
    dispose = vi.fn();
    setDocumentLeaseGate = vi.fn();
    constructor() { sockets.push(this); }
  },
}));

import { ConnectPlugin } from '../src/plugins/connect-plugin';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { connectModelInputs, connectWriteRefusals, reportConnectWriteRefusal } from '../src/core/hmi/connect-state';
import { configureDocumentLease, connectModelValuesAllowed, connectModelValuesReadable,
  getConnectLease, LEASE_HELD_ELSEWHERE, resetConnectDocumentLease,
  setConnectLeaseTransport, transitionConnectDocument } from '../src/core/hmi/connect-document-lease';
import { resetConnectWriteSeat } from '../src/core/hmi/connect-write-seat';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';

let plugin: ConnectPlugin;
const loaded = {} as LoadResult;
function viewer(signalStore: SignalStore): RVViewer {
  return { signalStore, loadTrust: { trusted: true }, on: vi.fn(() => vi.fn()) } as unknown as RVViewer;
}
function model(): SignalStore {
  const store = new SignalStore();
  store.register('InputA', 'Machine/InputA', false, 'PLCInputBool');
  store.register('InputB', 'Machine/InputB', false, 'PLCInputBool');
  store.register('External', '__iface__/external', false, 'PLCInputBool');
  return store;
}

// Cold lazy imports could otherwise still be pending when this test file ends.
beforeAll(async () => {
  await import('../src/core/hmi/connect-config-ops');
  await import('../src/core/hmi/connect-signal-ops');
  await import('../src/core/hmi/connect-profiles');
}, 30_000);

beforeEach(async () => {
  vi.useFakeTimers();
  sockets.length = 0;
  resetConnectWriteSeat();
  resetConnectDocumentLease();
  configureDocumentLease(true);
  setConnectLeaseTransport(vi.fn(async () => ({ type: 'lease_result' as const, requestId: 'lease',
    ok: false, reason: 'held-by-other', holder: 'browser abc' })));
  await transitionConnectDocument({ projectId: 'project', documentId: 'model' });
  plugin = new ConnectPlugin();
});
afterEach(async () => {
  plugin.dispose();
  // Let detach's asynchronous lease transition finish before resetting its state.
  await transitionConnectDocument(null);
  resetConnectDocumentLease();
  resetConnectWriteSeat();
  vi.clearAllTimers();
  vi.useRealTimers();
  await vi.dynamicImportSettled();
});

describe('CONNECT model-input counter lifecycle', () => {
  it('counts attached model inputs while foreign ownership blocks discovery', () => {
    expect(getConnectLease().error).toBe(LEASE_HELD_ELSEWHERE);
    expect(connectModelValuesAllowed()).toBe(false);
    expect(connectModelValuesReadable()).toBe(false);
    plugin.onModelLoaded(loaded, viewer(model()));
    expect(sockets[0].connect).toHaveBeenCalledOnce();
    expect(sockets[0].setDocumentLeaseGate).toHaveBeenLastCalledWith(true, false, null, false);
    expect(connectModelInputs.getSnapshot().count).toBe(2);
  });

  it('follows catalog additions and model replacement, removing old subscriptions', () => {
    const first = model();
    plugin.onModelLoaded(loaded, viewer(first));
    first.register('InputC', 'Machine/InputC', false, 'PLCInputBool');
    first.notifyCatalogChanged({ registered: ['InputC'], released: [], removed: [], metaChanged: [] });
    expect(connectModelInputs.getSnapshot().count).toBe(3);
    const second = new SignalStore();
    second.register('Next', 'Other/Next', false, 'PLCInputInt');
    plugin.onModelLoaded(loaded, viewer(second));
    expect(connectModelInputs.getSnapshot().count).toBe(1);
    first.notifyCatalogChanged({ registered: ['InputC'], released: [], removed: [], metaChanged: [] });
    expect(connectModelInputs.getSnapshot().count).toBe(1);
  });

  it('plan-951: a write refusal belongs to its model and is gone when another model loads', () => {
    plugin.onModelLoaded(loaded, viewer(model()));
    reportConnectWriteRefusal();
    expect(connectWriteRefusals.getSnapshot().count).toBe(1);
    plugin.onModelLoaded(loaded, viewer(model()));
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
  });

  it.each(['clear', 'deactivate', 'dispose'] as const)('resets the count on %s', action => {
    const store = model();
    const current = viewer(store);
    plugin.onModelLoaded(loaded, current);
    expect(connectModelInputs.getSnapshot().count).toBe(2);
    if (action === 'clear') plugin.onModelCleared(current);
    else if (action === 'deactivate') plugin.onDeactivate();
    else plugin.dispose();
    expect(connectModelInputs.getSnapshot().count).toBe(0);
    store.notifyCatalogChanged({ registered: [], released: [], removed: [], metaChanged: [] });
    expect(connectModelInputs.getSnapshot().count).toBe(0);
  });
});
