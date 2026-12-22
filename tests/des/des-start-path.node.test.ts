// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import type { BindContextHost } from '../../src/core/behavior-runtime';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { ContextMenuStore } from '../../src/core/hmi/context-menu-store';
import { defineMaterialFlow, type MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { registerMaterialFlow, _resetMaterialFlowRegistry } from '../../src/core/material-flow/registry';
import { DESRunner } from '../../src/plugins/des/des-runner';
import * as binding from '../../src/plugins/des/des-scene-binding';
import { CarrierOwner, DesHandoverBackend, PluginOwnerRegistry } from '../../src/plugins/des/fleet/des-handover';
import { ACTION_INDEX, registerAction } from '../../src/plugins/des/rv-des-named-actions';

const runners: DESRunner[] = [];
const bindScene = binding.bindSceneToRunner;
const bindingObservers = new Map<DESRunner, () => void>();
const ownerAction = ACTION_INDEX.get('Test532.OwnerWork') ?? registerAction('Test532.OwnerWork', context => {
  (context.data as () => void)();
}, 'non-persistent');
beforeEach(() => {
  _resetMaterialFlowRegistry();
  vi.spyOn(binding, 'bindSceneToRunner').mockImplementation((runner, root, host) => {
    const count = bindScene(runner, root, host);
    bindingObservers.get(runner)?.();
    return count;
  });
});
afterEach(() => {
  for (const runner of runners.splice(0)) runner.dispose();
  bindingObservers.clear();
  vi.restoreAllMocks();
});

function world(version: 1 | 2, failOnce = false) {
  const runner = new DESRunner({ subMode: 'step', masterSeed: 7, durationSeconds: 100 });
  runners.push(runner);
  runner.setRngVersion(version);
  const manager = runner.getManager(), scene = new Scene(), anchor = new Object3D();
  const owners = new PluginOwnerRegistry(), released = vi.fn();
  let owner: CarrierOwner, shouldFail = failOnce, binds = 0;
  let instanceDraws: number[] = [], ownerDraws: number[] = [];
  const source = defineMaterialFlow({
    type: 'Test532Source', kind: 'source', schema: {}, continuous: {},
    setup() { instanceDraws = []; ownerDraws = []; },
    des: {
      onGenerate(self) {
        self.in(1, 'ProcessComplete');
        const ownerWork = () => {
          expect(manager.getComponentByEntityId(owner.entityId)).toBe(owner);
          ownerDraws.push(owner.rng!.next());
          owner.recordOutput();
          if (ownerDraws.length < 8) manager.scheduleEventByIndex(manager.currentTime + 0.25 + ownerDraws.at(-1)!,
            ownerAction, owner.entityId, -1, 0, ownerWork);
        };
        manager.scheduleEventByIndex(0.5, ownerAction, owner.entityId, -1, 0, ownerWork);
        if (shouldFail) { shouldFail = false; throw new Error('fail once after bind'); }
      },
      onProcessComplete(self) {
        instanceDraws.push(self.rng!.next());
        runner.liveInstances[0].adapter.recordOutput();
        if (instanceDraws.length < 8) self.in(0.25 + instanceDraws.at(-1)!, 'ProcessComplete');
      },
    },
  }) as MaterialFlowDefinition;
  registerMaterialFlow(source);
  const node = new Object3D(); node.name = 'Source'; anchor.name = 'Fork';
  node.userData.realvirtual = { [source.type]: {} }; scene.add(node, anchor);
  const host: BindContextHost = {
    signalStore: new SignalStore(), registry: null, drives: [], on: () => () => {},
    desAddresses: { getAddressForNode: n => `test532:${n.name}`,
      forEachNode: cb => scene.traverse(n => cb(n.name, n)) },
    contextMenu: new ContextMenuStore(), getPlugin: () => undefined,
  };
  bindingObservers.set(runner, () => {
    binds++;
    // Real handover owners and snapshot providers are constructed only at bind time.
    const backend = new DesHandoverBackend(runner, scene, new Map(), new Map(),
      new Map([['V', { root: scene, anchor, lift: null }]]), new Map(), owners);
    owner = backend.carrierOf('V')!;
    owner.desId = 'test532:Fork@CarrierOwner';
    runner.onSceneUnbind(() => { backend.dispose(); owners.clear(); released(); });
  });
  const topology = { root: scene, host };
  const start = () => runner.start([source], topology);
  const finish = () => {
    manager.processEvents(100);
    return {
      eventCount: manager.totalEventsProcessed, finalTime: manager.currentTime,
      components: Array.from({ length: manager.componentCount }, (_, id) => {
        const component = manager.getComponentByEntityId(id)! as CarrierOwner;
        return { id: component.entityId, desId: component.desId, processed: component.getStatistics().totalProcessed };
      }),
      instanceDraws: [...instanceDraws], ownerDraws: [...ownerDraws],
    };
  };
  return { runner, manager, scene, start, finish, released, get binds() { return binds; }, get owner() { return owner; } };
}

describe('LOP #532: failed DES starts and RNG id validation', () => {
  it.each([1, 2] as const)('rebinds bind-time owners after a failed start with RNG v%s', version => {
    const fresh = world(version); fresh.start();
    const expected = fresh.finish();
    expect(expected.eventCount).toBe(16);
    expect(expected.components.map(c => c.processed)).toEqual([8, 8]);
    expect(expected.instanceDraws).toHaveLength(8);
    expect(expected.ownerDraws).toHaveLength(8);
    const retry = world(version, true);
    expect(retry.start).toThrow('fail once after bind');
    expect(retry.manager.queuedEventCount).toBe(0);
    expect(retry.manager.componentCount).toBe(0);
    retry.start();
    expect(retry.manager.getComponentByEntityId(retry.owner.entityId)).toBe(retry.owner);
    expect(retry.owner.entityId).toBe(fresh.owner.entityId);
    expect(retry.binds).toBe(2);
    expect(retry.released).toHaveBeenCalledOnce();
    expect(retry.finish()).toEqual(expected);
    retry.runner.dispose();
    expect(retry.released).toHaveBeenCalledTimes(2);
  });

  it('rejects duplicate RNG v2 ids changed by setup on retained slots', () => {
    const w = world(2); w.start();
    const instance = w.runner.liveInstances[0], adapter = instance.adapter;
    const setup = instance.def.setup;
    instance.def.setup = self => { setup?.(self); adapter.desId = w.owner.desId; };
    expect(() => w.runner.reset()).toThrow(`des-rng-duplicate-id: ${w.owner.desId}`);
    expect(w.manager.queuedEventCount).toBe(0);
    expect(w.manager.componentCount).toBe(0);
  });
});
