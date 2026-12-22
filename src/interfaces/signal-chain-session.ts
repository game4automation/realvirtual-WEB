// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { signalChainNow, type LoopProbeAnnouncement, type SignalChainHooks, type SignalChainStamp } from './signal-chain-types';
import type { TransportInboundMessage } from './signal-transport-core';

export interface SignalChainRun {
  probe: LoopProbeAnnouncement;
  active: boolean;
  reason: string | null;
  received: number;
  superseded: number;
  samples: SignalChainStamp[];
}

let current: SignalChainRun | null = null;
let recorded = new Set<number>();
const listeners = new Set<(probe: LoopProbeAnnouncement | null) => void>();
export const getSignalChainRun = (): SignalChainRun | null => current;

/** Called synchronously by the existing CONNECT channel, including when AI control is off. */
export function announceLoopProbe(raw: unknown): void {
  const p = raw as Partial<LoopProbeAnnouncement> | null;
  if (!p || p.type !== 'loop_probe' || !['started', 'ended'].includes(p.state ?? '')
    || typeof p.probeId !== 'string' || !p.probeId || typeof p.outSignal !== 'string' || !p.outSignal
    || typeof p.inSignal !== 'string' || !p.inSignal || p.inSignal === p.outSignal) return;
  const probe = p as LoopProbeAnnouncement;
  if (probe.state === 'ended') {
    if (current?.probe.probeId === probe.probeId) stopSignalChain('ended');
    return;
  }
  if (current?.probe.probeId === probe.probeId) return;
  stopSignalChain('replaced');
  current = { probe, active: true, reason: null, received: 0, superseded: 0, samples: [] };
  recorded = new Set();
  for (const listener of listeners) listener(probe);
}

export function stopSignalChain(reason: string): void {
  if (!current?.active) return;
  current.active = false;
  current.reason = reason;
  for (const listener of listeners) listener(null);
}

/** A completed socket send may reach the window just after the channel's ended notice. */
export function recordSignalChainSample(stamp: SignalChainStamp): void {
  if (!current || (!current.active && current.reason !== 'ended')
    || stamp.probeId !== current.probe.probeId || recorded.has(stamp.sequence)) return;
  recorded.add(stamp.sequence);
  current.samples.push(stamp);
}

/** Installed behind the existing connection import(). The hot-path hook is null when idle. */
export function watchSignalChain(
  install: (hooks: SignalChainHooks | null) => void,
  post: (msg: TransportInboundMessage) => void,
  now = signalChainNow,
): () => void {
  const listener = (probe: LoopProbeAnnouncement | null): void => {
    install(null);
    post({ type: 'loop_probe', probe });
    if (!probe || !current) return;
    const run = current;
    let pending: SignalChainStamp | null = null;
    let committed: SignalChainStamp | null = null;
    install({
      message(msg) {
        recordSignalChainSample(msg.stamp);
      },
      delta(chain) {
        if (!chain || chain.stamp.probeId !== probe.probeId) return;
        run.superseded += chain.superseded + (pending ? 1 : 0);
        run.received += chain.received;
        pending = chain.stamp;
      },
      commit(signals) {
        if (!pending || signals[probe.outSignal] !== pending.value) return;
        committed = { ...pending, commitAt: now() };
        pending = null;
      },
      outgoing(signals) {
        const stamp = committed && signals[probe.inSignal] === committed.value ? committed : undefined;
        post({ type: 'outgoing', signals, ...(stamp ? { chain: stamp } : {}) });
        if (stamp) committed = null;
      },
      stop: stopSignalChain,
    });
  };
  listeners.add(listener);
  if (current?.active) listener(current.probe);
  return () => {
    stopSignalChain('disconnected');
    listeners.delete(listener);
    install(null);
  };
}
