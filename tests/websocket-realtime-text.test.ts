// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { reloadViewer } from '../src/core/hmi/viewer-reload';

import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SIGNAL_TEXT_HARD_LIMIT } from '../src/core/engine/rv-signal-text';
import type { SignalValue } from '../src/interfaces/base-industrial-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import * as writeRuntime from '../src/interfaces/write-reconcile';
import {
  SignalTransport,
  type TransportInboundMessage,
  type TransportOutboundMessage,
  type WebSocketLike,
} from '../src/interfaces/signal-transport-core';

vi.mock('../src/core/hmi/viewer-reload', () => ({ reloadViewer: vi.fn() }));

let catalog = { signals: {} as Record<string, unknown>, signalTypes: {} as Record<string, string> };
const sockets: MockSocket[] = [];

class MockSocket implements WebSocketLike {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  sent: string[] = [];

  constructor(_url: string) {
    sockets.push(this);
    queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); });
  }
  send(raw: string): void {
    this.sent.push(raw);
    const message = JSON.parse(raw);
    if (message.type === 'import_request') {
      queueMicrotask(() => this.message({ type: 'import_answer', ...catalog }));
    } else if (message.type === 'subscribe') {
      // Deliberately synchronous: the worker must know the type before the host replies.
      this.message({ type: 'snapshot', signals: catalog.signals });
    }
  }
  close(): void { this.readyState = 3; }
  message(message: unknown): void { this.onmessage?.({ data: JSON.stringify(message) }); }
}

/** The worker shell's message boundary, including structured cloning and async delivery. */
class MockWorker {
  static messages: TransportInboundMessage[] = [];
  onmessage: ((event: { data: TransportOutboundMessage }) => void) | null = null;
  private active = true;
  private transport = new SignalTransport({
    createSocket: url => new MockSocket(url),
    post: message => {
      const data = structuredClone(message);
      queueMicrotask(() => { if (this.active) this.onmessage?.({ data }); });
    },
  });
  postMessage(message: TransportInboundMessage): void {
    const data = structuredClone(message);
    MockWorker.messages.push(data);
    queueMicrotask(() => { if (this.active) this.transport.handleInbound(data); });
  }
  terminate(): void {
    this.active = false;
    this.transport.handleInbound({ type: 'disconnect' });
  }
}

class TestInterface extends WebSocketRealtimeInterface {
  protected override writeRuntime = writeRuntime;
  attach(store: SignalStore): void { this.signalStore = store; }
  incoming(): Record<string, SignalValue> { return Object.fromEntries(this.pendingIncoming); }
  clearIncoming(): void { this.pendingIncoming.clear(); }
}

const interfaces: TestInterface[] = [];
afterEach(() => {
  for (const iface of interfaces.splice(0)) iface.disconnect();
  sockets.length = 0;
  MockWorker.messages = [];
  vi.restoreAllMocks();
  vi.mocked(reloadViewer).mockClear();
  vi.unstubAllGlobals();
});

async function connect(worker: boolean): Promise<{ iface: TestInterface; store: SignalStore; socket: MockSocket }> {
  vi.stubGlobal('WebSocket', MockSocket);
  vi.stubGlobal('Worker', worker ? MockWorker : undefined);
  const iface = new TestInterface();
  interfaces.push(iface);
  const store = new SignalStore();
  iface.attach(store);
  await iface.connect({ ...INTERFACE_DEFAULTS, wsAddress: 'localhost', wsPort: 7000 });
  return { iface, store, socket: sockets.at(-1)! };
}

describe('WebSocket realtime text', () => {
  it.each([false, true])('reloads once through the wire parser without signal writes (worker=%s)', async worker => {
    catalog = { signals: {}, signalTypes: {} };
    const { iface, store, socket } = await connect(worker);
    iface.setProviderProvenanceEnabled(false); // the CONNECT plugin's own stream
    const write = vi.fn();
    store.setWriteAttemptObserver(write);
    const sentBefore = socket.sent.length;
    // Extra signal data must not turn page control into a signal update.
    socket.message({ type: 'viewer_reload', signals: { Unexpected: true } });
    await Promise.resolve();
    expect(reloadViewer).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    expect(iface.incoming()).toEqual({});
    expect(socket.sent).toHaveLength(sentBefore);
  });

  it.each([false, true])('a realtime interface not owned by CONNECT never reloads the page (worker=%s)', async worker => {
    catalog = { signals: {}, signalTypes: {} };
    const { socket } = await connect(worker);
    socket.message({ type: 'viewer_reload' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(reloadViewer).not.toHaveBeenCalled();
  });

  it.each([false, true])('ignores unknown wire types and detached sockets (worker=%s)', async worker => {
    catalog = { signals: {}, signalTypes: {} };
    const { iface, store, socket } = await connect(worker);
    iface.setProviderProvenanceEnabled(false);
    const write = vi.fn();
    store.setWriteAttemptObserver(write);
    socket.message({ type: 'unknown_control', signals: { Unexpected: true } });
    await Promise.resolve();
    expect(reloadViewer).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(iface.incoming()).toEqual({});
    const detachedHandler = socket.onmessage;
    iface.disconnect();
    detachedHandler?.({ data: JSON.stringify({ type: 'viewer_reload' }) });
    await Promise.resolve();
    expect(reloadViewer).not.toHaveBeenCalled();
  });

  it.each([false, true])('registers text defaults and sends JSON strings (worker=%s)', async worker => {
    catalog = { signals: { Code: '' }, signalTypes: { Code: 'PLCInputText' } };
    const { iface, store, socket } = await connect(worker);
    expect(iface.discoveredSignals).toEqual([{ name: 'Code', type: 'text', direction: 'input', initialValue: '' }]);
    expect(store.getType('Code')).toBe('PLCInputText');
    expect(store.getText('Code')).toBe('');
    store.set('Code', '0042');
    iface.onFixedUpdatePost(1 / 60);
    await expect.poll(() => socket.sent.map(raw => JSON.parse(raw)).filter(m => m.type === 'data'))
      .toEqual([{ type: 'data', version: 2, signals: { Code: '0042' } }]);
    expect(socket.sent.at(-1)).toContain('"Code":"0042"');
  });

  it('keeps worker and inline results identical after rediscovery, retyping and reconnect', async () => {
    async function scenario(worker: boolean): Promise<Record<string, SignalValue>[]> {
      const signals = { Code: '0042', Speed: '12', Run: true, Unknown: { value: 1 } };
      catalog = { signals, signalTypes: { Code: 'PLCOutputText', Speed: 'PLCOutputFloat', Run: 'PLCOutputBool', Unknown: 'Custom' } };
      const { iface } = await connect(worker);
      const results: Record<string, SignalValue>[] = [];
      async function capture(expected: Record<string, SignalValue>): Promise<void> {
        await expect.poll(() => iface.incoming()).toEqual(expected);
        results.push(iface.incoming());
        iface.clearIncoming();
      }
      const text = { Code: '0042', Speed: 12, Run: true };
      await capture(text);
      for (const type of ['PLCOutputText', 'PLCOutputFloat', 'PLCOutputText']) {
        catalog.signalTypes.Code = type;
        await iface.rediscover();
        await capture({ ...text, Code: type === 'PLCOutputText' ? '0042' : 42 });
      }
      iface.disconnect();
      await iface.connect({ ...INTERFACE_DEFAULTS, wsAddress: 'localhost', wsPort: 7000 });
      await capture(text);
      if (worker) {
        expect(MockWorker.messages.filter(m => m.type === 'settings').map(m => m.textNames))
          .toEqual([['Code'], ['Code'], [], ['Code'], ['Code']]);
      }
      iface.disconnect();
      return results;
    }
    expect(await scenario(true)).toEqual(await scenario(false));
  });

  it.each([false, true])('clamps import values and incoming updates (worker=%s)', async worker => {
    catalog = { signals: { Code: 'x'.repeat(SIGNAL_TEXT_HARD_LIMIT + 10) }, signalTypes: { Code: 'PLCOutputText' } };
    const { iface, socket } = await connect(worker);
    expect(iface.discoveredSignals[0].initialValue).toBe('x'.repeat(SIGNAL_TEXT_HARD_LIMIT));
    await expect.poll(() => iface.incoming().Code).toBe('x'.repeat(SIGNAL_TEXT_HARD_LIMIT));
    iface.clearIncoming();
    socket.message({ type: 'data', signals: { Code: 'y'.repeat(SIGNAL_TEXT_HARD_LIMIT + 10) } });
    await expect.poll(() => iface.incoming().Code).toBe('y'.repeat(SIGNAL_TEXT_HARD_LIMIT));
  });
});
