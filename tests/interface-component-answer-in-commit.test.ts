// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2359 Phase 0 — the echo guard of the incoming commit.
 *
 * A model component that answers an incoming PLC output synchronously — here a
 * `SignalConnector` copying `Test_Out` onto `Test_In` of the SAME interface —
 * writes while `onFixedUpdatePre` is still inside `setMany`. The guard of the
 * outgoing subscription must drop only the echo of the names the commit itself
 * applied, never the component's write to another name: that answer belongs in
 * `dirtyOutgoing` and goes out in the same tick's `onFixedUpdatePost`.
 */

import type { SignalValue } from '../src/interfaces/base-industrial-interface';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeConnectorWorld } from './helpers/signal-connector-rig';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { BaseIndustrialInterface, type SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import { announceLoopProbe, watchSignalChain } from '../src/interfaces/signal-chain-session';
import { signalChainSummary } from '../src/interfaces/signal-chain-summary';
import type { SignalChainHooks } from '../src/interfaces/signal-chain-types';

class AnswerInterface extends BaseIndustrialInterface {
  readonly id = 'answer-test';
  readonly protocolName = 'test';
  readonly sent: Record<string, SignalValue>[] = [];
  readonly descriptors: SignalDescriptor[] = [
    { name: 'Test_Out', direction: 'output', type: 'bool', initialValue: false },
    { name: 'Test_In', direction: 'input', type: 'bool', initialValue: false },
  ];
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> { return this.descriptors; }
  protected sendSignals(signals: Record<string, SignalValue>): void {
    this.sent.push({ ...signals });
    this.signalChain?.outgoing(signals);
  }
  measure(hooks: SignalChainHooks | null): void { this.signalChain = hooks; }
  incoming(signals: Record<string, SignalValue>): void { this.bufferIncoming(signals); }
  pendingOutgoing(): ReadonlyMap<string, SignalValue> { return this.dirtyOutgoing; }
}

beforeEach(() => { resetSlotAuthority(); resetProblemsForTests(); });
afterEach(() => { resetSlotAuthority(); resetProblemsForTests(); });

async function rig() {
  const w = makeConnectorWorld();
  const out = w.signal('Test_Out', 'PLCOutputBool');
  const inp = w.signal('Test_In', 'PLCInputBool');
  w.connector('Answer', { Mode: 'Copy', SourceBool: out, TargetBool: inp });
  const iface = new AnswerInterface();
  const viewer = {
    signalStore: w.store,
    emit: () => {},
    setConnectionState: () => {},
    signalBindingManager: {
      feedbackEvaluationVersion: 0, feedbackReconcileReady: true, feedbackLiveVersion: 0,
      collectFeedbackLevels: () => {},
    },
  } as unknown as RVViewer;
  iface.onModelLoaded({} as LoadResult, viewer);
  await iface.connect({} as InterfaceSettings);
  viewer.signalBindingManager!.feedbackEvaluationVersion++;
  // First snapshot completes the initial sync; both sides agree on false.
  iface.incoming({ Test_Out: false, Test_In: false });
  iface.onFixedUpdatePre(0.02);
  iface.onFixedUpdatePost(0.02);
  iface.sent.length = 0;
  return { w, iface, dispose: () => { iface.dispose(); w.dispose(); } };
}

describe('echo guard of the incoming commit (plan-2359)', () => {
  it('stamps the real PRE writer commit before a synchronous component answer', async () => {
    const { w, iface, dispose } = await rig();
    let hooks: SignalChainHooks | null = null;
    let at = 1010;
    const stop = watchSignalChain(h => { hooks = h; iface.measure(h); }, msg => {
      if (msg.type === 'outgoing' && msg.chain) {
        hooks!.message({ type: 'chain_sent', stamp: { ...msg.chain, sentAt: 1014 } });
      }
    }, () => at);
    try {
      announceLoopProbe({ type: 'loop_probe', state: 'started', probeId: 'commit-test', outSignal: 'Test_Out', inSignal: 'Test_In' });
      hooks!.delta({ stamp: { probeId: 'commit-test', sequence: 1, value: true, recvAt: 1000 }, received: 1, superseded: 0 });
      iface.incoming({ Test_Out: true });
      iface.onFixedUpdatePre(0.02);
      expect(w.store.get('Test_In')).toBe(true);
      at = 1012;
      iface.onFixedUpdatePost(0.02);
      expect(signalChainSummary()).toMatchObject({ samples: 1,
        receiveToCommit: { meanMs: 10, maxMs: 10 }, commitToSend: { meanMs: 4, maxMs: 4 } });
      iface.onModelCleared();
      expect(hooks).toBeNull();
      expect(signalChainSummary()).toMatchObject({ active: false, reason: 'model changed' });
    } finally { stop(); dispose(); }
  });

  it('sends a component answer on another name of the same interface in the same tick', async () => {
    const { w, iface, dispose } = await rig();
    try {
      iface.incoming({ Test_Out: true });
      iface.onFixedUpdatePre(0.02);
      expect(w.store.get('Test_In')).toBe(true);
      expect(iface.pendingOutgoing().get('Test_In')).toBe(true);
      iface.onFixedUpdatePost(0.02);
      expect(iface.sent).toEqual([{ Test_In: true }]);

      // The falling edge answers the same way.
      iface.incoming({ Test_Out: false });
      iface.onFixedUpdatePre(0.02);
      iface.onFixedUpdatePost(0.02);
      expect(iface.sent).toEqual([{ Test_In: true }, { Test_In: false }]);
    } finally { dispose(); }
  });

  it('still drops the echo of an incoming PLC input, even when a component targets that name', async () => {
    const { w, iface, dispose } = await rig();
    try {
      iface.incoming({ Test_In: true });
      iface.onFixedUpdatePre(0.02);
      expect(w.store.get('Test_In')).toBe(true);
      expect(iface.pendingOutgoing().has('Test_In')).toBe(false);
      iface.onFixedUpdatePost(0.02);
      expect(iface.sent).toEqual([]);
    } finally { dispose(); }
  });

  it('sends the component answer when the batch carries both names (e.g. a full snapshot)', async () => {
    const { w, iface, dispose } = await rig();
    try {
      // The snapshot names Test_In with the remote's old level; the connector answers
      // Test_Out -> Test_In = true inside the commit. That answer is a real write.
      iface.incoming({ Test_Out: true, Test_In: false });
      iface.onFixedUpdatePre(0.02);
      expect(w.store.get('Test_In')).toBe(true);
      expect(iface.pendingOutgoing().get('Test_In')).toBe(true);
      iface.onFixedUpdatePost(0.02);
      expect(iface.sent).toEqual([{ Test_In: true }]);
    } finally { dispose(); }
  });

  it('sends nothing twice when the component answer equals the batch value', async () => {
    const { w, iface, dispose } = await rig();
    try {
      iface.incoming({ Test_Out: true, Test_In: true });
      iface.onFixedUpdatePre(0.02);
      expect(w.store.get('Test_In')).toBe(true);
      expect(iface.pendingOutgoing().has('Test_In')).toBe(false);
      iface.onFixedUpdatePost(0.02);
      expect(iface.sent).toEqual([]);
    } finally { dispose(); }
  });
});
