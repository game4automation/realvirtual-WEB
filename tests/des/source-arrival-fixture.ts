// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Group, Object3D } from 'three';
import { vi } from 'vitest';
import type { SignalStore } from '../../src/core/engine/rv-signal-store';
import { runnerFixture } from './runner-fixture';
import { continuationWorld } from './continuation-world-fixture';
import { resetDESMUCounter } from '../../src/plugins/des/rv-des-mu';

/** Synthetic, renderer-free production binding, shared by node and browser tests. */
export function sourceArrivalFixture(options: {
  props?: Record<string, unknown>; seed?: number; gate?: boolean; rngVersion?: 1 | 2;
  /** Store handed to the runner host (a test registers the SourceGenerate signal in it first). */
  signalStore?: SignalStore;
} = {}) {
  resetDESMUCounter();
  const root = new Group(); root.name = 'ArrivalLine';
  const node = new Object3D(); node.name = 'Source';
  node.userData.realvirtual = { Source: { AutomaticGeneration: false, Interval: 2, ...options.props } };
  root.add(node);
  const target = new Object3D(); target.name = options.gate ? 'Gate' : 'Sink'; target.position.x = 10;
  target.userData.realvirtual = options.gate ? { Station: { ProcessingTime: 0 } } : { Sink: {} };
  root.add(target);
  if (options.gate) {
    const sink = new Object3D(); sink.name = 'Sink'; sink.position.x = 20;
    sink.userData.realvirtual = { Sink: {} }; root.add(sink);
  }
  const f = runnerFixture(root, options.seed ?? 2435, null, undefined, true, options.signalStore);
  if (options.rngVersion !== undefined) { f.manager.reset(); f.manager.setRngVersion(options.rngVersion); }
  const source = f.components.find(c => c.node === node)!;
  const downstream = f.components.find(c => c.node === target)!;
  source.nextComponents = [downstream]; downstream.previousComponents = [source];
  if (options.gate) {
    const sink = f.components.find(c => c.node.name === 'Sink')!;
    downstream.nextComponents = [sink]; sink.previousComponents = [downstream];
  }
  const arrivals: number[] = [];
  const createMU = f.runner.createMU.bind(f.runner);
  vi.spyOn(f.runner, 'createMU').mockImplementation((...args) => {
    arrivals.push(f.manager.currentTime);
    return createMU(...args);
  });
  f.manager.duration = 100_000;
  f.runner.start([], { root, host: f.host });
  const continuation = continuationWorld(f.runner);
  return {
    ...f, ...continuation, runner: f.runner, root, node, source, downstream, arrivals,
    get generated() { return (source.self.local as unknown as { generated: number }).generated; },
    get pending() { return (source.self.local as unknown as { pending: unknown }).pending; },
  };
}
