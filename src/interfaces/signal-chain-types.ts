// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../core/engine/rv-signal-value';

export interface LoopProbeAnnouncement {
  type: 'loop_probe';
  state: 'started' | 'ended';
  outSignal: string;
  inSignal: string;
  probeId: string;
}

export interface SignalChainStamp {
  probeId: string;
  sequence: number;
  value: SignalValue;
  recvAt: number;
  commitAt?: number;
  sentAt?: number;
}

export interface SignalChainDelta {
  stamp: SignalChainStamp;
  received: number;
  superseded: number;
}

export type SignalChainMessage = { type: 'chain_sent'; stamp: SignalChainStamp };

export interface SignalChainHooks {
  message(msg: SignalChainMessage): void;
  delta(chain?: SignalChainDelta): void;
  commit(signals: Record<string, SignalValue>): void;
  outgoing(signals: Record<string, SignalValue>): void;
  stop(reason: string): void;
}

/** Shared epoch clock across worker and window; never mix relative time origins. */
export const signalChainNow = (): number => performance.timeOrigin + performance.now();
