// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** CONNECT write handshake and inline transport, loaded before socket creation. */
import { connectLeadingEdge, subscribeConnectPerformance } from '../core/hmi/connect-performance';
export { connectLeadingEdge } from '../core/hmi/connect-performance';
import { subscribeConnectLease } from '../core/hmi/connect-document-lease';
import type { SignalValue } from './base-industrial-interface';
import { randomUuid } from '../core/engine/rv-random-uuid';
import { SignalTransport, REAL_TIMERS } from './signal-transport-core';
import type { TransportOutboundMessage, WebSocketLike } from './signal-transport-core';
import type { TransportInboundMessage } from './signal-transport-core';
import type { TransportPort } from './websocket-realtime-interface';
import type { ConnectWriteResyncResult } from '../core/hmi/connect-types';
import { ConnectClockTickChannel } from './connect-clock-tick';
export { reportConnectWriteDrop, setConnectWriteResyncTransport } from '../core/hmi/connect-store';
export { watchSignalChain, recordSignalChainSample } from './signal-chain-session';

/** Bind each clock/ACK to its port, including messages queued during reconnect. */
export function attachClockTicks(port: TransportPort, receive: (msg: TransportOutboundMessage) => void): ConnectClockTickChannel {
  const channel = new ConnectClockTickChannel(msg => port.postMessage(msg));
  port.onMessage(msg => {
    if (msg.type === 'tick' || msg.type === 'clock_timeout') channel.receive(msg);
    else receive(msg);
  });
  return channel;
}

type Levels = Record<string, SignalValue>;
type Request = { type: string; requestId: string; interfaceId?: string; complete?: boolean; manual?: boolean };
type Reply = Extract<TransportOutboundMessage, { type: 'resync_ready' | 'resync_result' }>;

/** Request bookkeeping shares the handshake's lazy boundary. */
export class WriteResyncRequests {
  private readonly pending = new Map<string, { resolve: (message: Reply) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private automaticInFlight = false;
  private unsupported = false;
  private interfaceVersion = 0;
  private retryAt = 0;
  private failures = 0;

  constructor(private readonly send: (request: Request) => void) {}

  exchange(request: Request): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(request.requestId); reject(new Error('CONNECT write reconciliation timed out (10s).')); }, 10_000);
      this.pending.set(request.requestId, { resolve, reject, timer });
      this.send(request);
    });
  }

  deliver(message: Reply): void {
    const pending = this.pending.get(message.requestId);
    if (pending) { clearTimeout(pending.timer); this.pending.delete(message.requestId); pending.resolve(message); }
  }

  /** A different set of running workers may support the handshake. */
  interfacesChanged(): boolean {
    this.interfaceVersion++;
    const retry = this.unsupported;
    this.unsupported = false;
    return retry;
  }

  /** Automatic retries share the lazy handshake's lifetime and generation guard. */
  automatic(context: {
    generation(): number;
    request(): Promise<ConnectWriteResyncResult>;
    ready(): boolean;
    setPending(pending: boolean): void;
  }): void | Promise<void> {
    if (this.unsupported) { context.setPending(false); return; }
    if (this.automaticInFlight || Date.now() < this.retryAt) return;
    const version = this.interfaceVersion;
    const generation = context.generation();
    this.automaticInFlight = true;
    context.setPending(false);
    return context.request().then(() => {
      if (generation !== context.generation()) return;
      this.failures = 0;
      if (!context.ready()) context.setPending(true);
    }).catch(error => {
      if (generation === context.generation()) {
        if (error instanceof WriteResyncRefusal && error.reason === 'write-resync-unsupported') {
          // A late refusal from the previous worker set must not suppress the next attempt.
          this.unsupported = version === this.interfaceVersion;
          this.failures = this.retryAt = 0;
          context.setPending(!this.unsupported);
          return;
        }
        context.setPending(true);
        this.retryAt = Date.now() + Math.min(5000, 250 * 2 ** this.failures++);
      }
      throw error;
    }).finally(() => {
      if (generation === context.generation()) this.automaticInFlight = false;
    });
  }

  cancel(): void {
    this.automaticInFlight = false;
    this.unsupported = false;
    this.retryAt = this.failures = 0;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('CONNECT connection or document lease changed.'));
    }
    this.pending.clear();
  }
}

interface WriteReconcileContext {
  available(): boolean;
  generation(): number;
  exchange(request: Request): Promise<Reply>;
  levels(): Map<string, SignalValue>;
  complete(): boolean;
  send(frame: { values: Levels; request: { type: 'data'; version: number; resyncId: string; signals: Levels } }): void;
}

class WriteResyncRefusal extends Error {
  constructor(readonly reason?: string) { super(refusalText(reason)); }
}

function refusalText(reason?: string): string {
  switch (reason) {
    case 'lease': return 'This tab does not hold the CONNECT document lease.';
    case 'interface-not-found': return 'The selected CONNECT interface no longer exists.';
    case 'interface-not-running': return 'The selected CONNECT interface is not running.';
    case 'write-resync-unsupported': return 'No running interface supports input write resynchronization.';
    default: return reason ? `Write reconciliation refused: ${reason}.` : 'Write reconciliation refused.';
  }
}

export async function performWriteResync(context: WriteReconcileContext, interfaceId?: string, manual = true): Promise<ConnectWriteResyncResult> {
  if (!context.available()) throw new Error('CONNECT write reconciliation is unavailable.');
  const generation = context.generation();
  const requestId = randomUuid();
  const ready = await context.exchange({ type: 'resync_begin', requestId, manual, ...(interfaceId ? { interfaceId } : {}) });
  if (!ready.ok) throw new WriteResyncRefusal(ready.reason);
  if (generation !== context.generation() || !context.available()) throw new Error('CONNECT connection or document lease changed.');
  const allowed = ready.type === 'resync_ready' && interfaceId ? new Set(ready.signals ?? []) : null;
  const entries = [...context.levels()].filter(([name]) => !allowed || allowed.has(name));
  for (let i = 0; i < entries.length; i += 500) {
    const signals = Object.fromEntries(entries.slice(i, i + 500));
    context.send({ values: signals, request: { type: 'data', version: 2, resyncId: requestId, signals } });
  }
  const result = await context.exchange({ type: 'resync_end', requestId, complete: context.complete() });
  if (!result.ok) throw new WriteResyncRefusal(result.reason);
  if (result.type !== 'resync_result') throw new Error('CONNECT returned an unexpected write reconciliation response.');
  return { interfaces: result.interfaces ?? [], message: result.message };
}

export function createInlinePort(): TransportPort {
  let handler: ((msg: TransportOutboundMessage) => void) | null = null;
  const transport = new SignalTransport({
    createSocket: (url: string): WebSocketLike => new WebSocket(url) as unknown as WebSocketLike,
    post: (msg) => handler?.(msg),
    timers: REAL_TIMERS,
  });
  return {
    postMessage: msg => transport.handleInbound(msg),
    terminate: () => transport.handleInbound({ type: 'disconnect' }),
    onMessage: cb => { handler = cb; },
  };
}

/** Subscribe before reading: selections and lease changes during chunk loading are
 * folded into the first sync. The owner keeps its synchronous raster selection
 * so a reconnect and a live setting change use the same current value.
 */
export function watchConnectStream(sync: () => void): () => void {
  const offLevel = subscribeConnectPerformance(sync);
  const offLease = subscribeConnectLease(sync);
  sync();
  return () => { offLevel(); offLease(); };
}

/** Transport settings share the socket's lazy boundary. */
export function watchTransportPerformance(send: (msg: TransportInboundMessage) => void, last: boolean): () => void {
  const sync = () => {
    const next = connectLeadingEdge();
    if (next === last) return;
    last = next;
    send({ type: 'settings', leadingEdge: next });
  };
  const off = subscribeConnectPerformance(sync);
  sync();
  return off;
}
