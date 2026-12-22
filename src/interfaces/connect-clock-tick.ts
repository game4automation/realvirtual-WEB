// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Loaded with the CONNECT transport/Realtime, never with startup. */
import type { TransportInboundMessage, TransportOutboundMessage } from './signal-transport-core';

let capableServer: string | null = null;
export function setConnectClockTickCapability(serverUrl: string, supported: boolean): void {
  capableServer = supported ? serverUrl : null;
}
export function connectClockTickSupported(serverUrl: string): boolean { return capableServer === serverUrl; }

/** One channel per socket incarnation. Clearing it also drops queued host ticks. */
export class ConnectClockTickChannel {
  private enabled = false;
  private enabledAtMs = Infinity;
  private listener: ((seq: number, postedAtMs: number) => void) | null = null;
  private unavailable: (() => void) | null = null;
  private readonly ack = { type: 'tick_ack' as const };

  constructor(private readonly send: (message: TransportInboundMessage) => void) {}

  enable(listener: (seq: number, postedAtMs: number) => void, unavailable?: () => void): void {
    this.listener = listener;
    this.unavailable = unavailable ?? null;
    if (this.enabled) return;
    this.enabled = true;
    this.enabledAtMs = performance.timeOrigin + performance.now();
    this.send({ type: 'clock', intervalMs: 4 });
  }

  disable(): void {
    this.listener = null;
    this.unavailable = null;
    if (!this.enabled) return;
    this.enabled = false;
    this.send({ type: 'clock', intervalMs: 0 });
  }

  receive(message: Extract<TransportOutboundMessage, { type: 'tick' | 'clock_timeout' }>): void {
    if (message.type === 'clock_timeout') {
      if (this.enabled) this.unavailable?.();
      return;
    }
    try { if (this.enabled && message.postedAtMs >= this.enabledAtMs) this.listener?.(message.seq, message.postedAtMs); }
    finally { this.send(this.ack); }
  }
}
