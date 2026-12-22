// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getSignalChainRun, type SignalChainRun } from './signal-chain-session';

/** Loaded only by a status query; transport and simulation never compute statistics. */
export function signalChainSummary(run: SignalChainRun | null = getSignalChainRun()) {
  const stats = (values: number[]) => values.length
    ? { meanMs: values.reduce((a, b) => a + b, 0) / values.length, maxMs: values.reduce((a, b) => Math.max(a, b), 0) }
    : { meanMs: null, maxMs: null };
  const samples = run?.samples.filter(s => s.commitAt !== undefined && s.sentAt !== undefined
    && s.commitAt >= s.recvAt && s.sentAt >= s.commitAt) ?? [];
  return {
    active: run?.active ?? false, probeId: run?.probe.probeId ?? null,
    outSignal: run?.probe.outSignal ?? null, inSignal: run?.probe.inSignal ?? null,
    reason: run?.reason ?? null, received: run?.received ?? 0, samples: samples.length,
    superseded: run?.superseded ?? 0,
    receiveToCommit: stats(samples.map(s => s.commitAt! - s.recvAt)),
    commitToSend: stats(samples.map(s => s.sentAt! - s.commitAt!)),
    receiveToSend: stats(samples.map(s => s.sentAt! - s.recvAt)),
  };
}
