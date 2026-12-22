// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../core/engine/rv-signal-value';

import { signalChainNow, type LoopProbeAnnouncement, type SignalChainDelta, type SignalChainStamp } from './signal-chain-types';
import type { PostFn } from './signal-transport-core';

/** Measurement-only worker state. No per-signal bookkeeping outside the announced pair. */
export class SignalChainWorker {
  private last: SignalValue | undefined;
  private sequence = 0;
  private pending: SignalChainStamp | null = null;
  private received = 0;
  constructor(readonly probe: LoopProbeAnnouncement, private post: PostFn, private now = signalChainNow) {}

  receive(values: Record<string, SignalValue>): void {
    const value = values[this.probe.outSignal];
    if (value === undefined || value === this.last) return;
    this.last = value;
    this.received++;
    this.pending = {
      probeId: this.probe.probeId, sequence: ++this.sequence, value, recvAt: this.now(),
    };
  }

  drain(signals: Record<string, SignalValue>): SignalChainDelta | undefined {
    if (!this.pending || signals[this.probe.outSignal] !== this.pending.value) return;
    const delta = { stamp: this.pending, received: this.received, superseded: this.received - 1 };
    this.pending = null;
    this.received = 0;
    return delta;
  }

  sent(signals: Record<string, SignalValue>, stamp?: SignalChainStamp): void {
    if (!stamp || stamp.probeId !== this.probe.probeId || signals[this.probe.inSignal] !== stamp.value) return;
    this.post({ type: 'chain_sent', stamp: { ...stamp, sentAt: this.now() } });
  }
}
