// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { SignalChainWorker } from '../src/interfaces/signal-chain-worker';
import { announceLoopProbe, getSignalChainRun, stopSignalChain, watchSignalChain } from '../src/interfaces/signal-chain-session';
import { signalChainSummary } from '../src/interfaces/signal-chain-summary';
import type { SignalChainHooks, LoopProbeAnnouncement, SignalChainStamp } from '../src/interfaces/signal-chain-types';
import type { TransportInboundMessage, TransportOutboundMessage } from '../src/interfaces/signal-transport-core';

const probe: LoopProbeAnnouncement = { type: 'loop_probe', state: 'started', probeId: 'probe-1', outSignal: 'Probe_Out', inSignal: 'Probe_In' };
let sequence = 0;
afterEach(() => stopSignalChain('test cleanup'));

function rig() {
  let hooks: SignalChainHooks | null = null;
  let at = 1000;
  const posts: TransportOutboundMessage[] = [];
  const outbound: TransportInboundMessage[] = [];
  const next = { ...probe, probeId: `measure-${++sequence}` };
  const worker = new SignalChainWorker(next, msg => posts.push(msg), () => at);
  const dispose = watchSignalChain(next => { hooks = next; }, msg => outbound.push(msg), () => at);
  announceLoopProbe(next);
  return {
    worker, posts, outbound, dispose,
    hooks: () => hooks!, at: (t: number) => { at = t; },
    delta(values: Record<string, boolean | number>) { hooks!.delta(worker.drain(values)); },
    send(values: Record<string, boolean | number>) {
      hooks!.outgoing(values);
      const msg = outbound.at(-1)!;
      if (msg.type === 'outgoing') worker.sent(msg.signals, msg.chain);
      const result = posts.at(-1);
      if (result?.type === 'chain_sent') hooks!.message(result);
    },
  };
}

describe('announced signal chain', () => {
  it('stamps each value change before coalescing and excludes superseded values', () => {
    const r = rig();
    try {
      r.worker.receive({ Probe_Out: true });
      r.at(1002); r.worker.receive({ Probe_Out: false });
      r.at(1003); r.worker.receive({ Probe_Out: true, Unrelated: 3 });
      r.worker.receive({ Probe_Out: true }); // repeated level is not another edge
      r.delta({ Probe_Out: true });
      r.at(1010); r.hooks().commit({ Probe_Out: true });
      r.at(1012); r.send({ Probe_In: true, Independent: false });
      expect(signalChainSummary()).toMatchObject({ received: 3, superseded: 2, samples: 1,
        receiveToCommit: { meanMs: 7, maxMs: 7 }, commitToSend: { meanMs: 2, maxMs: 2 }, receiveToSend: { meanMs: 9, maxMs: 9 } });
    } finally { r.dispose(); }
  });

  it('counts deltas overwritten on the window before a simulation commit', () => {
    const r = rig();
    try {
      r.worker.receive({ Probe_Out: true }); r.delta({ Probe_Out: true });
      r.at(1004); r.worker.receive({ Probe_Out: false }); r.delta({ Probe_Out: false });
      r.at(1010); r.hooks().commit({ Probe_Out: false });
      r.at(1015); r.send({ Probe_In: false });
      expect(signalChainSummary()).toMatchObject({ received: 2, superseded: 1, samples: 1, receiveToSend: { meanMs: 11, maxMs: 11 } });
    } finally { r.dispose(); }
  });

  it('ignores unrelated and wrong-level feedback, then records the matching actual send once', () => {
    const r = rig();
    try {
      r.worker.receive({ Probe_Out: true }); r.delta({ Probe_Out: true });
      r.at(1010); r.hooks().commit({ Probe_Out: true });
      r.send({ Independent: true }); r.send({ Probe_In: false });
      expect(signalChainSummary().samples).toBe(0);
      r.at(1018); r.send({ Probe_In: true, Independent: true });
      r.send({ Probe_In: true });
      expect(signalChainSummary()).toMatchObject({ samples: 1, receiveToSend: { meanMs: 18, maxMs: 18 } });
    } finally { r.dispose(); }
  });

  it('does not use another signal or an uncommitted stamp as the commit point', () => {
    const r = rig();
    try {
      r.worker.receive({ Probe_Out: true }); r.delta({ Probe_Out: true });
      r.hooks().commit({ Other: true }); r.send({ Probe_In: true });
      expect(signalChainSummary().samples).toBe(0);
    } finally { r.dispose(); }
  });

  it('keeps an already completed send that arrives just after the ended notice', () => {
    const r = rig();
    try {
      r.worker.receive({ Probe_Out: true }); r.delta({ Probe_Out: true });
      r.at(1010); r.hooks().commit({ Probe_Out: true });
      const hooks = r.hooks();
      hooks.outgoing({ Probe_In: true });
      const outgoing = r.outbound.at(-1)!;
      if (outgoing.type !== 'outgoing' || !outgoing.chain) throw new Error('Missing measured send');
      r.worker.sent(outgoing.signals, outgoing.chain);
      stopSignalChain('ended');
      const completed = r.posts.at(-1)!;
      if (completed.type !== 'chain_sent') throw new Error('Missing send stamp');
      hooks.message(completed);
      expect(signalChainSummary()).toMatchObject({ active: false, reason: 'ended', samples: 1 });
    } finally { r.dispose(); }
  });

  it.each(['disconnected', 'model changed', 'document changed'])('removes active hooks on %s and never resumes a stopped run', reason => {
    let hooks: SignalChainHooks | null = null;
    const messages: TransportInboundMessage[] = [];
    const dispose = watchSignalChain(h => { hooks = h; }, m => messages.push(m));
    try {
      const next = { ...probe, probeId: `lifecycle-${reason}` };
      announceLoopProbe(next); expect(hooks).not.toBeNull();
      stopSignalChain(reason);
      expect(hooks).toBeNull();
      expect(messages.at(-1)).toEqual({ type: 'loop_probe', probe: null });
      expect(signalChainSummary()).toMatchObject({ active: false, reason });
      announceLoopProbe(next); expect(hooks).toBeNull();
    } finally { dispose(); }
  });

  it('ignores malformed notices and an old ended notice after a new run', () => {
    announceLoopProbe({ ...probe, probeId: '' });
    announceLoopProbe({ ...probe, probeId: 'probe-2' });
    announceLoopProbe({ ...probe, state: 'ended' });
    expect(getSignalChainRun()).toMatchObject({ active: true, probe: { probeId: 'probe-2' } });
    announceLoopProbe({ ...probe, probeId: 'probe-2', state: 'ended' });
    expect(signalChainSummary().active).toBe(false);
  });

  it('computes mean and maximum only from completed ordered stamps', () => {
    const stamps: SignalChainStamp[] = [
      { probeId: 'x', sequence: 1, value: true, recvAt: 100, commitAt: 110, sentAt: 115 },
      { probeId: 'x', sequence: 2, value: false, recvAt: 120, commitAt: 140, sentAt: 150 },
      { probeId: 'x', sequence: 3, value: true, recvAt: 155 },
      { probeId: 'x', sequence: 4, value: false, recvAt: 160, commitAt: 159, sentAt: 170 },
    ];
    expect(signalChainSummary({ probe, active: false, reason: 'ended', received: 4, superseded: 0, samples: stamps }))
      .toMatchObject({ samples: 2, receiveToCommit: { meanMs: 15, maxMs: 20 }, commitToSend: { meanMs: 7.5, maxMs: 10 }, receiveToSend: { meanMs: 22.5, maxMs: 30 } });
  });
});
