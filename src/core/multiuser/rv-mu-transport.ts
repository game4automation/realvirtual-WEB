// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Connection state shared by multiuser transports. */
export type MuTransportState = 'idle' | 'connecting' | 'open' | 'closed' | 'error';

/** String transport independent of networking, rendering and the protocol codec. */
export interface MuTransport {
  readonly state: MuTransportState;
  open(): Promise<void>;
  /** Pagehide permits reload recovery; an explicit close ends participation. */
  close(reason?: 'pagehide'): void;
  send(data: string): void;
  onMessage(cb: (data: string) => void): () => void;
  onStateChange(cb: (state: MuTransportState) => void): () => void;
}

/** Creates a transport without opening it. */
export type MuTransportFactory = (url: string) => MuTransport;

class LoopbackTransport implements MuTransport {
  peer!: LoopbackTransport;
  private _state: MuTransportState = 'idle';
  private _generation = 0;
  private readonly _messages = new Set<(data: string) => void>();
  private readonly _states = new Set<(state: MuTransportState) => void>();

  get state(): MuTransportState { return this._state; }

  open(): Promise<void> {
    this._setState('open');
    return Promise.resolve();
  }

  close(): void {
    this._generation++;
    this._setState('closed');
  }

  send(data: string): void {
    const peer = this.peer;
    if (this.state !== 'open' || peer.state !== 'open') {
      throw new Error('Both loopback transports must be open before sending');
    }
    const generation = peer._generation;
    // Microtasks preserve send order without synchronous receive callbacks.
    queueMicrotask(() => {
      if (peer.state !== 'open' || peer._generation !== generation) return;
      for (const cb of [...peer._messages]) {
        if (peer.state !== 'open' || peer._generation !== generation) break;
        if (peer._messages.has(cb)) cb(data);
      }
    });
  }

  onMessage(cb: (data: string) => void): () => void {
    this._messages.add(cb);
    return () => { this._messages.delete(cb); };
  }

  onStateChange(cb: (state: MuTransportState) => void): () => void {
    this._states.add(cb);
    return () => { this._states.delete(cb); };
  }

  private _setState(state: MuTransportState): void {
    if (state === this._state) return;
    this._state = state;
    for (const cb of [...this._states]) {
      if (this._state !== state) break;
      if (this._states.has(cb)) cb(state);
    }
  }
}

/**
 * Two in-memory endpoints for tests, with no network connection.
 * Open both endpoints before sending. Messages arrive in microtasks; closing
 * the receiver discards pending delivery, including across a subsequent open.
 * Each endpoint opens and closes independently.
 */
export function createLoopbackPair(): [MuTransport, MuTransport] {
  const first = new LoopbackTransport();
  const second = new LoopbackTransport();
  first.peer = second;
  second.peer = first;
  return [first, second];
}
