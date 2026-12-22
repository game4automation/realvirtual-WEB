// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import type { TransportInboundMessage, TransportOutboundMessage } from '../src/interfaces/signal-transport-core';
import type { LeaseTransport } from '../src/core/hmi/connect-document-lease';
import type { SeatTransport } from '../src/core/hmi/connect-write-seat';
import * as writeRuntime from '../src/interfaces/write-reconcile';

// Same injected-port fixture as websocket-realtime-worker-facade.test.ts.
class MockPort {
  inbound: TransportInboundMessage[] = [];
  private handler: ((message: TransportOutboundMessage) => void) | null = null;
  postMessage(message: TransportInboundMessage): void { this.inbound.push(message); }
  terminate(): void {}
  onMessage(handler: (message: TransportOutboundMessage) => void): void { this.handler = handler; }
  emit(message: TransportOutboundMessage): void { this.handler?.(message); }
  inboundOfType<T extends TransportInboundMessage['type']>(type: T): Extract<TransportInboundMessage, { type: T }>[] {
    return this.inbound.filter(message => message.type === type) as Extract<TransportInboundMessage, { type: T }>[];
  }
}
class TestWsInterface extends WebSocketRealtimeInterface {
  protected override writeRuntime = writeRuntime;
  readonly port = new MockPort();
  protected override createPort() { return this.port; }
}

function priv<T>(object: unknown, key: string): T { return (object as Record<string, T>)[key]; }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('CONNECT on a page served over plain http', () => {
  it('exchanges lease, seat and resync requests and receives a signal without secure-context crypto', async () => {
    const descriptors = ['subtle', 'randomUUID'].map(key => [key, Object.getOwnPropertyDescriptor(crypto, key)] as const);
    const iface = new TestWsInterface();
    try {
      for (const [key] of descriptors) Object.defineProperty(crypto, key, { configurable: true, get: () => undefined });
      expect(crypto.subtle).toBeUndefined();
      expect(crypto.randomUUID).toBeUndefined();
      const store = new SignalStore();
      const viewer = { signalStore: store, emit: () => {} } as unknown as Parameters<TestWsInterface['onModelLoaded']>[1];
      iface.onModelLoaded({} as Parameters<TestWsInterface['onModelLoaded']>[0], viewer);
      const connection = iface.connect({ ...INTERFACE_DEFAULTS, activeType: 'websocket-realtime', wsAddress: 'localhost', wsPort: 7000 });
      iface.port.emit({ type: 'open' });
      await vi.waitFor(() => expect(iface.port.inboundOfType('discover')).toHaveLength(1));
      iface.port.emit({ type: 'import_answer', signals: { A: false }, signalTypes: { A: 'PLCInputBool' } });
      await connection;

      const lease = priv<LeaseTransport>(iface, 'leaseTransport')({ type: 'lease_activate', documentId: 'test-document', projectId: null });
      const leaseId = iface.port.inboundOfType('lease_request')[0].request.requestId as string;
      expect(leaseId).toMatch(uuid);
      iface.port.emit({ type: 'lease_result', requestId: leaseId, ok: true, leaseId: 'lease' });
      await expect(lease).resolves.toMatchObject({ ok: true });
      const seat = priv<SeatTransport>(iface, 'seatTransport')({ type: 'write_seat_takeover' });
      const seatId = iface.port.inboundOfType('seat_request')[0].request.requestId as string;
      expect(seatId).toMatch(uuid);
      iface.port.emit({ type: 'write_seat_takeover_result', requestId: seatId, ok: true });
      await expect(seat).resolves.toMatchObject({ ok: true });

      const sent: unknown[] = [];
      const requests = new writeRuntime.WriteResyncRequests(request => {
        sent.push(request);
        queueMicrotask(() => requests.deliver(request.type === 'resync_begin'
          ? { type: 'resync_ready', requestId: request.requestId, ok: true }
          : { type: 'resync_result', requestId: request.requestId, ok: true, interfaces: ['test-interface'] }));
      });
      const frames: unknown[] = [];
      const result = await writeRuntime.performWriteResync({
        available: () => true, generation: () => 0, exchange: request => requests.exchange(request),
        levels: () => new Map([['A', true]]), complete: () => true, send: frame => frames.push(frame),
      });
      expect(result.interfaces).toEqual(['test-interface']);
      expect(sent).toEqual([
        { type: 'resync_begin', requestId: expect.stringMatching(uuid), manual: true },
        { type: 'resync_end', requestId: expect.stringMatching(uuid), complete: true },
      ]);
      expect(frames).toEqual([{ values: { A: true }, request: { type: 'data', version: 2, resyncId: (sent[0] as { requestId: string }).requestId, signals: { A: true } } }]);
      expect(new Set([leaseId, seatId, (sent[0] as { requestId: string }).requestId]).size).toBe(3);
      iface.port.emit({ type: 'delta', signals: { A: true } });
      iface.onFixedUpdatePre(0);
      expect(store.get('A')).toBe(true);
    } finally {
      iface.dispose();
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(crypto, key, descriptor);
        else Reflect.deleteProperty(crypto, key);
      }
    }
  });
});

