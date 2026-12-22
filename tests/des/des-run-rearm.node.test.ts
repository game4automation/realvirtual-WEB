// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import type { BindContextHost } from '../../src/core/behavior-runtime';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { ContextMenuStore } from '../../src/core/hmi/context-menu-store';
import { defineMaterialFlow, type MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import type { MaterialFlowSelf } from '../../src/core/material-flow/material-flow-self';
import { _resetMaterialFlowRegistry, registerMaterialFlow } from '../../src/core/material-flow/registry';
import { SFC32 } from '../../src/core/rv-rng-distribution';
import { DESRunner } from '../../src/plugins/des/des-runner';
import { bindSceneToRunner } from '../../src/plugins/des/des-scene-binding';
import { CarrierOwner, PluginOwnerRegistry } from '../../src/plugins/des/fleet/des-handover';
import { CHECKPOINT_ACTION, WARMUP_ACTION } from '../../src/plugins/des/rv-des-event';
import type { DESComponent } from '../../src/plugins/des/rv-des-component';

const N = 8;
const runners: DESRunner[] = [];
beforeEach(() => { _resetMaterialFlowRegistry(); });
afterEach(() => {
  for (const runner of runners.splice(0)) runner.dispose();
  vi.restoreAllMocks();
});

/** Two sources and real fleet carrier registrations, all using production RNG/statistics. */
function world(version: 1 | 2, seed = 7, warmup = 0) {
  const runner = new DESRunner({ subMode: 'step', masterSeed: seed, durationSeconds: 100 });
  runners.push(runner);
  const manager = runner.getManager();
  manager.setRngVersion(version);
  manager.statResetTime = warmup;
  const scene = new Scene(), owners = new PluginOwnerRegistry();
  const anchors = new Map<Object3D, Object3D>();
  const runs = new Map<MaterialFlowSelf, { owner: CarrierOwner; instanceDraws: number[]; ownerDraws: number[] }>();
  const generate = vi.fn((self: MaterialFlowSelf) => { self.in(1, 'ProcessComplete'); });
  const source = defineMaterialFlow({
    type: 'Test524RearmSource', kind: 'source', schema: {}, continuous: {},
    setup(self) {
      const owner = owners.get(CarrierOwner, anchors.get(self.root)!, manager);
      owner.desId = `fleet:${self.root.name}@CarrierOwner`;
      runs.set(self, { owner, instanceDraws: [], ownerDraws: [] });
    },
    des: {
      onGenerate: generate,
      onProcessComplete(self) {
        const run = runs.get(self)!;
        const instanceDraw = self.rng!.next(), ownerDraw = run.owner.rng!.next();
        run.instanceDraws.push(instanceDraw); run.ownerDraws.push(ownerDraw);
        runner.liveInstances.find(i => i.self === self)!.adapter.recordOutput();
        run.owner.recordOutput();
        run.owner.setState('Working');
        if (run.instanceDraws.length < N) self.in(0.25 + instanceDraw + ownerDraw, 'ProcessComplete');
      },
    },
  }) as MaterialFlowDefinition;
  registerMaterialFlow(source);
  for (const name of ['A', 'B']) {
    const node = new Object3D(), anchor = new Object3D();
    node.name = name; anchor.name = `${name}Fork`;
    node.userData.realvirtual = { [source.type]: {} };
    scene.add(node, anchor); anchors.set(node, anchor);
  }
  const host: BindContextHost = {
    signalStore: new SignalStore(), registry: null, drives: [], on: () => () => {},
    desAddresses: { getAddressForNode: node => `test524:${node.name}`,
      forEachNode: cb => scene.traverse(node => cb(node.name, node)) },
    contextMenu: new ContextMenuStore(), getPlugin: () => undefined,
  };
  bindSceneToRunner(runner, scene, host);
  const modelQueue = () => manager.getEventQueueSnapshot().filter(e =>
    e.actionName !== CHECKPOINT_ACTION && e.actionName !== WARMUP_ACTION);
  const expectStart = (operation: () => void) => {
    const before = generate.mock.calls.length;
    operation();
    const calls = generate.mock.calls.slice(before);
    expect(calls).toHaveLength(2);
    for (const { self } of runner.liveInstances) expect(calls.filter(([s]) => s === self)).toHaveLength(1);
    expect(modelQueue()).toHaveLength(2);
    expect(manager.queuedEventCount).toBe(2 + (warmup > 0 ? 1 : 0));
  };
  expectStart(() => runner.start([], { root: scene }));
  const components = () => Array.from({ length: manager.componentCount }, (_, id) =>
    manager.getComponentByEntityId(id) as DESComponent);
  const fingerprint = () => ({
    eventCount: manager.totalEventsProcessed, finalSimTime: manager.currentTime,
    components: components().map(c => ({ id: c.entityId, processed: c.getStatistics().totalProcessed })),
    draws: runner.liveInstances.map(({ self }) => {
      const { instanceDraws, ownerDraws } = runs.get(self)!;
      return { instanceDraws: [...instanceDraws], ownerDraws: [...ownerDraws] };
    }),
  });
  return { runner, manager, owners, components, fingerprint, expectStart,
    reset: () => expectStart(() => runner.reset()),
    finish() {
      manager.processEvents(1000);
      expect(modelQueue()).toHaveLength(0);
      const result = fingerprint();
      expect(result.eventCount).toBe(2 * N);
      expect(result.finalSimTime).toBeGreaterThan(1);
      expect(result.components.map(c => c.processed)).toEqual([N, N, N, N]);
      for (const draws of result.draws) {
        expect(draws.instanceDraws).toHaveLength(N); expect(draws.ownerDraws).toHaveLength(N);
      }
      return result;
    },
  };
}

describe('LOP #524: every binding component is re-armed for a new run', () => {
  for (const version of [1, 2] as const) {
    it.each([0, 0.5])(`reset run equals fresh run for RNG v${version}, warm-up %s`, warmup => {
      const fresh = world(version, 7, warmup);
      const expected = fresh.finish();
      const restarted = world(version, 7, warmup);
      restarted.manager.processEvents(3 + (warmup > 0 ? 1 : 0));
      expect(restarted.manager.totalEventsProcessed).toBe(3);
      const slots = restarted.components();
      const register = vi.spyOn(restarted.manager, 'registerComponent');
      restarted.reset();
      expect(restarted.components()).toEqual(slots);
      expect(register).not.toHaveBeenCalled();
      expect(restarted.finish()).toEqual(expected);
    });
  }

  it('re-arms real registry handover owners with the new seed and a fresh statistics window', () => {
    const w = world(1);
    w.manager.processEvents(3);
    const carriers = w.owners.all();
    expect(carriers).toHaveLength(2);
    for (const carrier of carriers) {
      carrier.resetStatistics(); // put the old window's baseline after time zero
      carrier.recordOutput(5);
      expect(carrier.getStatistics().totalProcessed).toBe(5);
    }
    const attach = w.components().map(c => vi.spyOn(c, 'attachManager'));
    const makeRng = vi.spyOn(w.manager, 'createComponentRng');
    w.runner.setMasterSeed(99);
    w.reset();
    expect(w.owners.all()).toEqual(carriers);
    expect(w.owners.created).toBe(2);
    expect(w.components().map(c => c.entityId)).toEqual([0, 1, 2, 3]);
    for (const call of attach) expect(call).toHaveBeenCalledExactlyOnceWith(w.manager);
    expect(makeRng.mock.calls).toEqual([[0], [1], [2], [3]]);
    for (const component of w.components()) {
      const acc = component.statAccumulators();
      expect(acc.statBaselineTime).toBe(0);
      expect(acc.stateStartTime).toBe(0);
      expect(acc.processedBaseline).toBe(component.totalProcessed);
      expect([...acc.stateTimings.values()]).toEqual([{ duration: 0, entries: 1 }]);
      expect(component.getStatistics().totalProcessed).toBe(0);
      const expected = new SFC32(99 + component.entityId);
      expect(Array.from({ length: N }, () => component.rng!.next())).toEqual(
        Array.from({ length: N }, () => expected.next()));
    }
  });
});
