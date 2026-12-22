// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2464 F1: a Station with ProcessingTime 0 hands its MU on from inside
 * `onAccept`. When the MU arrives through `tryTransferMU` the sender still holds
 * `mu.inTransfer`, `transferMU` answers `deferred` and nothing ever retried: the
 * first MU stayed forever. The accept-first commit must retry the hand-off.
 */

import { describe, it, expect } from 'vitest';
import { Object3D, Scene } from 'three';
import { runnerFixture } from './runner-fixture';

type Spec = { name: string; type: 'Source' | 'Station' | 'Sink'; props: Record<string, unknown> };

function build(specs: Spec[], count: number) {
  const scene = new Scene();
  for (const s of specs) {
    const node = new Object3D(); node.name = s.name;
    const props = s.type === 'Source' ? { Interval: 1, LimitNumber: true, MaxNumberMUs: count, ...s.props } : s.props;
    node.userData.realvirtual = { [s.type]: props };
    scene.add(node);
  }
  const fx = runnerFixture(scene);
  const byName = (n: string) => fx.components.find(c => c.node.name === n)!;
  const chain = specs.map(s => byName(s.name));
  for (let i = 0; i < chain.length - 1; i++) {
    chain[i].nextComponents = [chain[i + 1]];
    chain[i + 1].previousComponents = [chain[i]];
  }
  fx.runner.start([], { root: scene, host: fx.host });
  const run = (until: number) => {
    let guard = 0;
    while (fx.manager.currentTime < until && guard++ < 100000) fx.manager.processAnimated(0.5);
  };
  return { ...fx, chain, byName, run };
}

describe('Station with ProcessingTime 0 (plan-2464 F1)', () => {
  it('(a) Source -> Station(0) -> Sink: every MU reaches the Sink', () => {
    const N = 5;
    const w = build([
      { name: 'Src', type: 'Source', props: {} },
      { name: 'St', type: 'Station', props: { ProcessingTime: 0 } },
      { name: 'Snk', type: 'Sink', props: {} },
    ], N);
    w.run(60);
    expect(w.byName('Snk').totalProcessed).toBe(N);
    expect(w.byName('St').currentLoad).toBe(0);
    expect(w.byName('Src').totalProcessed).toBe(N);
  });

  it('(b) Source -> timed Station -> Station(0) -> Station(0) -> Sink', () => {
    const N = 5;
    const w = build([
      { name: 'Src', type: 'Source', props: {} },
      { name: 'Belt', type: 'Station', props: { ProcessingTime: 0.5 } },
      { name: 'A', type: 'Station', props: { ProcessingTime: 0 } },
      { name: 'B', type: 'Station', props: { ProcessingTime: 0 } },
      { name: 'Snk', type: 'Sink', props: {} },
    ], N);
    w.run(60);
    expect(w.byName('Snk').totalProcessed).toBe(N);
    expect(w.byName('A').currentLoad).toBe(0);
    expect(w.byName('B').currentLoad).toBe(0);
  });

  it('(c) downstream busy: the MU waits and moves on when it is free', () => {
    const N = 3;
    const w = build([
      { name: 'Src', type: 'Source', props: {} },
      { name: 'A', type: 'Station', props: { ProcessingTime: 0 } },
      { name: 'Slow', type: 'Station', props: { ProcessingTime: 10 } },
      { name: 'Snk', type: 'Sink', props: {} },
    ], N);
    w.run(5);
    expect(w.byName('Snk').totalProcessed).toBe(0);
    w.run(200);
    expect(w.byName('Snk').totalProcessed).toBe(N);
    expect(w.byName('A').currentLoad).toBe(0);
  });

  it('(d) a timed Station (accept-time hold, no inTransfer hand-off) is unchanged', () => {
    const N = 4;
    const w = build([
      { name: 'Src', type: 'Source', props: {} },
      { name: 'St', type: 'Station', props: { ProcessingTime: 2 } },
      { name: 'Snk', type: 'Sink', props: {} },
    ], N);
    w.run(100);
    expect(w.byName('Snk').totalProcessed).toBe(N);
  });
});

describe('stale deferred hand-off entry (plan-2464 F1 hardening)', () => {
  // Focused unit test on MaterialFlowAdapter: the scenario "deferred hand-off,
  // then refused accept" cannot be built through runnerFixture, so the deferred
  // answer and the rollback are driven directly on a timed Station's adapter.
  function timedStation() {
    const w = build([
      { name: 'Src', type: 'Source', props: { Interval: 100 } },
      { name: 'St', type: 'Station', props: { ProcessingTime: 5 } },
      { name: 'Snk', type: 'Sink', props: {} },
    ], 1);
    w.run(1);
    const st = w.byName('St') as unknown as {
      mus: { id: number; generation: number; inTransfer: boolean }[];
      transferMU(mu: unknown): string;
      acceptMU(mu: unknown): boolean;
      onTransferCommitted(mu: unknown): void;
      rollbackAccept(mu: unknown, saved: unknown): void;
    };
    const mu = st.mus[0];
    expect(mu).toBeDefined();
    const defer = (m: { inTransfer: boolean }) => {
      m.inTransfer = true;
      expect(st.transferMU(m)).toBe('deferred');
      m.inTransfer = false;
    };
    return { w, st, mu, defer, sinkCount: () => w.byName('Snk').totalProcessed };
  }

  it('a refused accept drops the entry: the revisiting recycled MU is processed for its full time', () => {
    const { w, st, mu, defer, sinkCount } = timedStation();
    defer(mu);
    st.rollbackAccept(mu, { owner: null, entryTime: 0, componentsVisited: 0 });
    expect(st.mus.length).toBe(0);
    expect(st.acceptMU(mu)).toBe(true); // same pooled MU object visits again
    st.onTransferCommitted(mu);
    expect(st.mus.length).toBe(1);
    expect(sinkCount()).toBe(0);
    // (the original accept's ProcessComplete event is still queued, so only the
    // early window is asserted: a stale entry would have passed the MU on already)
    w.run(3);
    expect(st.mus.length).toBe(1);
    expect(sinkCount()).toBe(0);
  });

  it('a commit of another MU clears the entry', () => {
    const { st, mu, defer, sinkCount } = timedStation();
    defer(mu);
    st.onTransferCommitted({ id: -7, generation: 0 }); // not this MU
    st.onTransferCommitted(mu);
    expect(st.mus.length).toBe(1);
    expect(sinkCount()).toBe(0);
  });

  it('a recycled slot (same id, new generation) does not match', () => {
    const { st, mu, defer, sinkCount } = timedStation();
    defer(mu);
    mu.generation++;
    st.onTransferCommitted(mu);
    expect(st.mus.length).toBe(1);
    expect(sinkCount()).toBe(0);
  });
});
