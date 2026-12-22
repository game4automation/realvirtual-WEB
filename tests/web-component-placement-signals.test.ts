// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { stampPlacementMarkers } from '../src/core/engine/rv-placement-instancer';
import { StatsRegistry } from '../src/core/stats/rv-stats-registry';
import { RVScriptHost } from '../src/core/engine/rv-script-host';
import { createSdkComponent } from '../src/core/sdk/rv-component-sdk';
import type { WebComponentEnvFactory } from '../src/core/engine/rv-web-component-registry';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { RVViewer } from '../src/core/rv-viewer';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  vi.unstubAllGlobals();
});

function fixture() {
  const root = new Object3D(); root.name = 'Model';
  const registry = new NodeRegistry();
  const store = new SignalStore();
  const plugin = new WebComponentPlugin();
  cleanups.push(() => plugin.dispose());
  const build = (plugin as unknown as {
    makeEnvFactory(result: LoadResult, viewer: RVViewer): WebComponentEnvFactory;
  }).makeEnvFactory({ root, registry, signalStore: store } as LoadResult,
    { stats: new StatsRegistry() } as RVViewer);
  const environment = (scope: string, kind: 'placed' | 'integrated' | 'plain' = 'placed') => {
    const parent = new Object3D(); parent.name = scope; root.add(parent);
    if (kind === 'placed') stampPlacementMarkers(parent, scope, scope, 'Station');
    else parent.userData.realvirtual = {
      InstanceScope: {}, ...(kind === 'integrated' ? { IntegratedReference: {} } : {}),
    };
    const node = new Object3D(); node.name = 'Script'; parent.add(node);
    const env = build({ node, nodeName: node.name, nodePath: `Model/${scope}/Script`, props: {},
      scheduler: { now: 0, in: () => 0, at: () => 0, cancel: () => {} },
      addTeardown: fn => cleanups.push(fn) });
    return { env, parent, signals: env.signals! };
  };
  return { store, environment };
}

describe.each([false, true])('WebComponent placement signals (gate %s)', released => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', released ? ['signals.placementLocal'] : []));

  it('reads, writes and subscribes independently, with explicit global access', () => {
    const { store, environment } = fixture();
    for (const name of ['Start', 'P1.Start', 'P2.Start', 'Line.Stop', '/Line.Stop']) {
      store.register(name, `PLC/${name}`, false, 'PLCInputBool');
    }
    const a = environment('P1'), b = environment('P2');
    const edgesA: unknown[] = [], edgesB: unknown[] = [], globalEdges: unknown[] = [];
    cleanups.push(a.signals.subscribe!('Start', value => edgesA.push(value)));
    cleanups.push(b.signals.subscribe!('Start', value => edgesB.push(value)));
    cleanups.push(b.signals.subscribe!('/Line.Stop', value => globalEdges.push(value)));
    a.signals.set('Start', true);
    expect(store.get('P1.Start')).toBe(released);
    expect(store.get('P2.Start')).toBe(false);
    expect(store.get('Start')).toBe(!released);
    expect(a.signals.get('Start')).toBe(true);
    expect(b.signals.get('Start')).toBe(!released);
    expect(edgesA).toEqual([true]);
    expect(edgesB).toEqual(released ? [] : [true]);
    a.signals.set('/Line.Stop', true);
    expect(store.get('Line.Stop')).toBe(released);
    expect(store.get('/Line.Stop')).toBe(!released);
    expect(b.signals.get('/Line.Stop')).toBe(true);
    expect(globalEdges).toEqual([true]);
  });

  it('never falls back to a same-named global when a local signal is absent', () => {
    const { store, environment } = fixture();
    store.register('Missing', 'PLC/Missing', true, 'PLCInputBool');
    const { signals } = environment('P1');
    const edges: unknown[] = [];
    const off = signals.subscribe!('Missing', value => edges.push(value));
    expect(signals.get('Missing')).toBe(released ? undefined : true);
    store.set('Missing', false);
    expect(edges).toEqual(released ? [] : [false]);
    signals.set('Missing', true);
    expect(store.get('Missing')).toBe(!released);
    if (released) expect(store.get('P1.Missing')).toBe(true);
    off();
  });

  it('uses the same bindings through real QuickJS self.signal handles and releases subscriptions', async () => {
    const { store, environment } = fixture();
    for (const prefix of ['', 'P1.', 'P2.']) {
      store.register(`${prefix}Start`, `PLC/${prefix}Start`, false, 'PLCInputBool');
      store.register(`${prefix}Command`, `PLC/${prefix}Command`, false, 'PLCInputBool');
    }
    store.register('Line.Stop', 'PLC/LineStop', false, 'PLCInputBool');
    store.register('/Line.Stop', 'PLC/SlashLineStop', false, 'PLCInputBool');
    const host = await RVScriptHost.create(); cleanups.push(() => host.dispose());
    const code = `function setup(self) {
      var start = self.signal('Start');
      self.log('read', start.bool);
      start.on(function(value) { self.log('edge', value); });
      self.signal('Command').set(true);
      self.signal('/Line.Stop').set(true);
      return {};
    }`;
    const logsA: unknown[][] = [], logsB: unknown[][] = [];
    const a = createSdkComponent(host, { ...environment('P1').env, log: (...args) => logsA.push(args) }, code, { callDeadlineMs: 200 });
    const b = createSdkComponent(host, { ...environment('P2').env, log: (...args) => logsB.push(args) }, code, { callDeadlineMs: 200 });
    cleanups.push(() => a.dispose(), () => b.dispose());
    expect(a.ok).toBe(true); expect(b.ok).toBe(true);
    expect(logsA).toEqual([['read', false]]); expect(logsB).toEqual([['read', false]]);
    expect(store.get('Command')).toBe(!released);
    expect(store.get('P1.Command')).toBe(released);
    expect(store.get('P2.Command')).toBe(released);
    expect(store.get('Line.Stop')).toBe(released);
    expect(store.get('/Line.Stop')).toBe(!released);
    store.set(released ? 'P1.Start' : 'Start', true);
    expect(logsA).toEqual([['read', false], ['edge', true]]);
    expect(logsB).toEqual(released ? [['read', false]] : [['read', false], ['edge', true]]);
    a.dispose(); b.dispose();
    store.set(released ? 'P1.Start' : 'Start', false);
    expect(logsA).toHaveLength(2);
    expect(logsB).toHaveLength(released ? 1 : 2);
  });

  it('treats integrated placements as local and ordinary InstanceScope markers as raw', () => {
    const { store, environment } = fixture();
    store.register('Start', 'PLC/Start', false, 'PLCInputBool');
    store.register('Integrated.Start', 'PLC/IntegratedStart', true, 'PLCInputBool');
    expect(environment('Integrated', 'integrated').signals.get('Start')).toBe(released);
    expect(environment('Ordinary', 'plain').signals.get('Start')).toBe(false);
  });

  it('reuses an established binding for reads, writes and subscriptions', () => {
    const { store, environment } = fixture();
    for (const name of ['Start', 'P1.Start', 'Renamed.Start']) store.register(name, `PLC/${name}`, false);
    const a = environment('P1');
    expect(a.signals.get('Start')).toBe(false);
    a.parent.name = 'Renamed';
    const edges: unknown[] = [];
    cleanups.push(a.signals.subscribe!('Start', value => edges.push(value)));
    a.signals.set('Start', true);
    expect(store.get(released ? 'P1.Start' : 'Start')).toBe(true);
    expect(store.get('Renamed.Start')).toBe(false);
    expect(edges).toEqual([true]);
  });
});
