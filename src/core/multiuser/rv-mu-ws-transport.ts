// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * WebSocket transport for a multiuser v2 relay (CONNECT `/multiuser`, plan-789).
 *
 * Carries strings only; the protocol, encryption and room handshake belong to the
 * plugin. One instance is one connection: after `close()` it stays closed.
 */

import type { MuTransport, MuTransportState } from './rv-mu-transport';

/** Liveness heartbeat interval (plan-2620 F4); the relay drops a heartbeating client after 120 s of silence. */
export const MU_HEARTBEAT_INTERVAL_MS = 30_000;
export const MU_HEARTBEAT_MESSAGE = '{"type":"heartbeat"}';

export interface WebSocketTransportOptions {
  heartbeatMs?: number;
  /** Injectable for tests. */
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  WebSocketImpl?: new (url: string) => WebSocket;
}

/**
 * Whether a relay control message announces heartbeat support. Only `room_created` (host) and
 * `room_state` (members) carry `features`; an older relay that never announces it never gets a
 * heartbeat, so it can never reject the unknown type.
 */
export function announcesHeartbeat(data: string): boolean {
  if (!data.includes('"heartbeat"')) return false;
  try {
    const message = JSON.parse(data) as { type?: unknown; features?: unknown };
    return (message.type === 'room_created' || message.type === 'room_state')
      && Array.isArray(message.features) && message.features.includes('heartbeat');
  } catch { return false; }
}

/** Turn an http(s) page origin or a bare host into the relay's ws(s) address. */
export function relayWebSocketUrl(address: string): string {
  const trimmed = address.trim();
  if (/^wss?:\/\//i.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    const url = new URL(trimmed);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    if (url.pathname === '/' || url.pathname === '') url.pathname = '/multiuser';
    return url.href;
  }
  return trimmed;
}

class WebSocketMuTransport implements MuTransport {
  private socket: WebSocket | null = null;
  private _state: MuTransportState = 'idle';
  private readonly messages = new Set<(data: string) => void>();
  private readonly states = new Set<(state: MuTransportState) => void>();

  private heartbeat: unknown = undefined;

  constructor(private readonly url: string, private readonly options: WebSocketTransportOptions = {}) {}

  get state(): MuTransportState { return this._state; }

  open(): Promise<void> {
    if (this._state !== 'idle') return Promise.reject(new Error('Multiuser transport was already opened.'));
    this.setState('connecting');
    return new Promise((resolve, reject) => {
      let socket: WebSocket;
      try { socket = new (this.options.WebSocketImpl ?? WebSocket)(relayWebSocketUrl(this.url)); } catch (error) {
        this.setState('error');
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.socket = socket;
      let opened = false;
      socket.onopen = () => { opened = true; this.setState('open'); resolve(); };
      socket.onmessage = event => {
        if (typeof event.data !== 'string') return;
        if (this.heartbeat === undefined && announcesHeartbeat(event.data)) this.startHeartbeat();
        for (const cb of [...this.messages]) cb(event.data);
      };
      socket.onerror = () => {
        if (!opened) { this.setState('error'); reject(new Error(`Cannot reach the multiuser relay at ${this.url}.`)); }
      };
      socket.onclose = () => {
        this.socket = null;
        this.stopHeartbeat();
        if (!opened) { this.setState('error'); reject(new Error(`Cannot reach the multiuser relay at ${this.url}.`)); return; }
        this.setState('closed');
      };
    });
  }

  close(): void {
    this.stopHeartbeat();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(1000); } catch { /* already closing */ }
    }
    this.setState('closed');
  }

  send(data: string): void {
    if (this._state !== 'open' || !this.socket) throw new Error('Multiuser transport is not open.');
    this.socket.send(data);
  }

  onMessage(cb: (data: string) => void): () => void {
    this.messages.add(cb);
    return () => { this.messages.delete(cb); };
  }

  onStateChange(cb: (state: MuTransportState) => void): () => void {
    this.states.add(cb);
    return () => { this.states.delete(cb); };
  }

  /** Starts after the join answer (room_created/room_state), once per connection. */
  private startHeartbeat(): void {
    const every = this.options.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
    this.heartbeat = every(() => {
      if (this._state !== 'open' || !this.socket) return;
      try { this.socket.send(MU_HEARTBEAT_MESSAGE); } catch { /* the close handler reports it */ }
    }, this.options.heartbeatMs ?? MU_HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat === undefined) return;
    const clear = this.options.clearInterval ?? ((handle: unknown) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));
    clear(this.heartbeat);
    this.heartbeat = undefined;
  }

  private setState(state: MuTransportState): void {
    if (this._state === state) return;
    this._state = state;
    for (const cb of [...this.states]) cb(state);
  }
}

/** Creates a relay transport without opening it. */
export function createWebSocketTransport(url: string, options?: WebSocketTransportOptions): MuTransport {
  return new WebSocketMuTransport(url, options);
}
