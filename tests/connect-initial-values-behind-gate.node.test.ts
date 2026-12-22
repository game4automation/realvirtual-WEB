// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Regression: PLC outputs read 0 after a page load, a document switch or a reconnect behind the
 * CONNECT document gate (UR10e-ROS acceptance, 2026-11-13). contract-signals rule 5.
 *
 * CONNECT sends its current values exactly once per socket — an `import_answer` and one baseline
 * `data` frame right after the handshake — and afterwards only deltas. With the document lease
 * (plan-2365a) the browser gate is still closed at that moment, so the transport drops the
 * baseline. When the gate opens, the facade re-reads the catalog; the `import_answer` that comes
 * back carries the very same values, but the base class used them only as `initialValue` for a
 * signal it has to register — a model signal is already registered and kept its model value (0).
 * A stopped plant never sends a delta, so the model stayed in the wrong pose.
 *
 * The fix makes the transport treat the initialized values of an `import_answer` like the
 * baseline snapshot: they enter the same ordered coalescer as `snapshot`/`data` frames.
 *
 * End to end here: the real facade, the real SignalTransport (no Worker), a mock socket that
 * plays CONNECT, and a SignalStore holding a model signal with a scene path.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { SignalValue } from '../src/interfaces/base-industrial-interface';
import { WebSocketRealtimeInterface, type TransportPort } from '../src/interfaces/websocket-realtime-interface';
import * as writeRuntime from '../src/interfaces/write-reconcile';
import {
  SignalTransport,
  type TransportOutboundMessage,
  type TransportTimers,
  type WebSocketLike,
} from '../src/interfaces/signal-transport-core';
import { INTERFACE_DEFAULTS, type InterfaceSettings } from '../src/interfaces/interface-settings-store';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';

// ── CONNECT stand-in ────────────────────────────────────────────────────────

/** A mock socket that answers like CONNECT's WebSocketBridge (baseline once, import on request). */
class ConnectSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(private readonly plc: PlcState) {}
  send(data: string): void {
    const msg = JSON.parse(data) as { type: string };
    if (msg.type === 'import_request') this.message(this.plc.importAnswer());
  }
  close(): void { this.readyState = 3; }
  /** Handshake as WebSocketBridge.HandleClientAsync does it: import_answer + one baseline data frame. */
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
    this.message(this.plc.importAnswer());
    this.message({ type: 'data', version: 2, signals: this.plc.initializedValues() });
  }
  serverClose(): void { this.readyState = 3; this.onclose?.({ code: 1006, reason: 'network lost' }); }
  message(obj: unknown): void { this.onmessage?.({ data: JSON.stringify(obj) }); }
}

class PlcState {
  values: Record<string, boolean | number> = {};
  types: Record<string, string> = {};
  uninitialized = new Set<string>();
  importAnswer(): unknown {
    return { type: 'import_answer', version: 2, signals: { ...this.values }, signalTypes: { ...this.types },
      uninitialized: [...this.uninitialized] };
  }
  initializedValues(): Record<string, boolean | number> {
    const out: Record<string, boolean | number> = {};
    for (const [k, v] of Object.entries(this.values)) if (!this.uninitialized.has(k)) out[k] = v;
    return out;
  }
}

/** Manual interval timers so the transport flush runs when the test says so. */
class ManualTimers implements TransportTimers {
  private next = 1;
  private readonly intervals = new Map<number, () => void>();
  private readonly timeouts = new Map<number, () => void>();
  setInterval = (cb: () => void): number => { const id = this.next++; this.intervals.set(id, cb); return id; };
  clearInterval = (h: number): void => { this.intervals.delete(h); };
  setTimeout = (cb: () => void): number => { const id = this.next++; this.timeouts.set(id, cb); return id; };
  clearTimeout = (h: number): void => { this.timeouts.delete(h); };
  now = (): number => 0;
  tick(): void { for (const cb of [...this.intervals.values()]) cb(); }
}

class GatedConnectInterface extends WebSocketRealtimeInterface {
  protected override writeRuntime = writeRuntime;
  readonly sockets: ConnectSocket[] = [];
  readonly timers = new ManualTimers();
  /** Every value set the transport handed to the main thread. */
  readonly delivered: Record<string, SignalValue>[] = [];
  constructor(private readonly plc: PlcState) { super(); }
  protected override createPort(): TransportPort {
    let handler: ((msg: TransportOutboundMessage) => void) | null = null;
    const transport = new SignalTransport({
      createSocket: () => { const s = new ConnectSocket(this.plc); this.sockets.push(s); return s; },
      post: (msg) => { if (msg.type === 'delta') this.delivered.push(msg.signals); handler?.(msg); },
      timers: this.timers,
    });
    return {
      postMessage: (msg) => transport.handleInbound(msg),
      terminate: () => transport.handleInbound({ type: 'disconnect' }),
      onMessage: (cb) => { handler = cb; },
    };
  }
  get socket(): ConnectSocket { return this.sockets[this.sockets.length - 1]; }
  /** One transport flush + one fixed-update PRE commit (what the sim loop does every tick). */
  pump(): void { this.timers.tick(); this.onFixedUpdatePre(1 / 60); this.onFixedUpdatePost(1 / 60); }
}

function settings(): InterfaceSettings {
  return { ...INTERFACE_DEFAULTS, activeType: 'websocket-realtime', wsAddress: 'localhost', wsPort: 5100, autoConnect: false };
}

/** A store holding a model signal with a real scene path (what a loaded GLB provides). */
function modelStore(): SignalStore {
  const store = new SignalStore();
  store.register('J1', 'UR10e/Base/J1', 0, 'PLCOutputFloat');
  store.register('Gripper', 'UR10e/Tool/Gripper', false, 'PLCOutputBool');
  return store;
}

function loadModel(iface: GatedConnectInterface, store: SignalStore): void {
  iface.onModelLoaded({} as LoadResult, { signalStore: store, emit: () => {} } as unknown as RVViewer);
}

function plcAtRest(): PlcState {
  const plc = new PlcState();
  plc.values = { J1: -1.57, Gripper: true, Unset: 0 };
  plc.types = { J1: 'PLCOutputFloat', Gripper: 'PLCOutputBool', Unset: 'PLCInputFloat' };
  plc.uninitialized.add('Unset');
  return plc;
}

/** Connect behind a closed document gate, then open it the way the lease handshake does. */
async function connectBehindGate(iface: GatedConnectInterface, open: () => void): Promise<void> {
  iface.setDocumentLeaseGate(true, false, null);
  const connecting = iface.connect(settings());
  iface.socket.open(); // CONNECT sends import_answer + baseline now — the gate is still closed.
  await Promise.resolve();
  open();
  await connecting;
}

const live: GatedConnectInterface[] = [];
afterEach(() => { for (const i of live.splice(0)) i.disconnect(); });

describe('CONNECT values behind the document gate (contract-signals rule 5)', () => {
  it('page load: a stopped plant shows its values once the lease opens the gate', async () => {
    const plc = plcAtRest();
    const iface = new GatedConnectInterface(plc); live.push(iface);
    const store = modelStore();
    loadModel(iface, store);

    await connectBehindGate(iface, () => iface.setDocumentLeaseGate(true, true, 'L1'));
    await vi.waitFor(() => { iface.pump(); expect(store.get('J1')).toBe(-1.57); });
    expect(store.get('Gripper')).toBe(true);
    // A never-set input's type default is no value the viewer may adopt (plan-563 F5).
    expect(iface.delivered.some((d) => 'Unset' in d)).toBe(false);
  });

  it('reader tab (plan-2365a): reads the plant values without write admission', async () => {
    const plc = plcAtRest();
    const iface = new GatedConnectInterface(plc); live.push(iface);
    const store = modelStore();
    loadModel(iface, store);

    await connectBehindGate(iface, () => iface.setDocumentLeaseGate(true, false, null, true));
    await vi.waitFor(() => { iface.pump(); expect(store.get('J1')).toBe(-1.57); });
    expect(store.get('Gripper')).toBe(true);
  });

  it('reconnect: values the plant took while the socket was down arrive although it is stopped', async () => {
    const plc = plcAtRest();
    const iface = new GatedConnectInterface(plc); live.push(iface);
    const store = modelStore();
    loadModel(iface, store);
    await connectBehindGate(iface, () => iface.setDocumentLeaseGate(true, true, 'L1'));
    await vi.waitFor(() => { iface.pump(); expect(store.get('J1')).toBe(-1.57); });

    // The socket drops; the controller moves on and stops again before the reconnect.
    iface.socket.serverClose();
    plc.values.J1 = 0.75;
    await connectBehindGate(iface, () => iface.setDocumentLeaseGate(true, true, 'L2'));
    await vi.waitFor(() => { iface.pump(); expect(store.get('J1')).toBe(0.75); });
  });

  it('document switch: the newly loaded model takes the plant values when the gate reopens', async () => {
    const plc = plcAtRest();
    const iface = new GatedConnectInterface(plc); live.push(iface);
    loadModel(iface, modelStore());
    await connectBehindGate(iface, () => iface.setDocumentLeaseGate(true, true, 'L1'));

    // Switch: the gate closes, a fresh model (defaults) loads, the new lease opens the gate again.
    iface.setDocumentLeaseGate(true, false, null);
    const next = modelStore();
    loadModel(iface, next);
    iface.setDocumentLeaseGate(true, true, 'L2');
    await vi.waitFor(() => { iface.pump(); expect(next.get('J1')).toBe(-1.57); }, { timeout: 3000 });
    expect(next.get('Gripper')).toBe(true);
  });
});
