// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Object3D } from 'three';
import {
  installMuLifecycleHooks, uninstallMuLifecycleHooks,
  emitLogicalSpawn, emitLogicalConsume, emitSimReset,
  type LogicalMU, type MuLifecycleHooks,
} from '../src/core/engine/rv-mu-lifecycle-hooks';
import { measureMUDataHotPath } from './helpers/rv-mu-data-allocation-guard';

const scope = {};
const installed: MuLifecycleHooks[] = [];
function install(hooks: MuLifecycleHooks): MuLifecycleHooks {
  installed.push(hooks);
  installMuLifecycleHooks(scope, hooks);
  return hooks;
}
function mu(id = 1): LogicalMU {
  return { id, node: {} as Object3D, isInstanced: false, logicalLifecycleEnded: false };
}
afterEach(() => {
  for (const hooks of installed) uninstallMuLifecycleHooks(scope, hooks);
  installed.length = 0;
});

describe('MU lifecycle hook registry', () => {
  it('allocates no collections while emitting within a scope', () => {
    const target = mu();
    let spawns = 0, consumes = 0, resets = 0;
    install({ onLogicalSpawn: () => spawns++, onLogicalConsume: () => consumes++, onSimReset: () => resets++ });
    const result = measureMUDataHotPath(() => {
      for (let i = 0; i < 10_000; i++) {
        emitLogicalSpawn(scope, target, target.node);
        emitLogicalConsume(scope, target);
        emitSimReset(scope);
      }
    });
    expect(result).toEqual({ control: 1, allocations: 0, splits: 0, joins: 0 });
    expect([spawns, consumes, resets]).toEqual([10_000, 10_000, 10_000]);
  });

  it('scopes duplicate detection and exact-reference removal to each engine', () => {
    const other = {};
    const onSimReset = vi.fn();
    const shared = install({ onSimReset });
    installMuLifecycleHooks(other, shared);
    try {
      uninstallMuLifecycleHooks(scope, shared);
      emitSimReset(scope);
      expect(onSimReset).not.toHaveBeenCalled();
      emitSimReset(other);
      expect(onSimReset).toHaveBeenCalledTimes(1);
      // A foreign installation must not even change a hook-free MU's latch.
      const target = Object.freeze(mu());
      emitLogicalSpawn(scope, target, target.node);
      emitLogicalConsume(scope, target);
      expect(target.logicalLifecycleEnded).toBe(false);
    } finally { uninstallMuLifecycleHooks(other, shared); }
  });

  it('is a state-preserving no-op without installed hooks', () => {
    const target = Object.freeze(mu());
    const template = {} as Object3D;
    expect(() => {
      emitLogicalSpawn(scope, target, template);
      emitLogicalConsume(scope, target);
      emitSimReset(scope);
    }).not.toThrow();
    expect(target.logicalLifecycleEnded).toBe(false);
  });

  it('delivers all three events to independent installations in order', () => {
    const events: string[] = [];
    const target = mu();
    const template = {} as Object3D;
    for (const name of ['a', 'b']) install({
      onLogicalSpawn: (actual, actualTemplate) => {
        expect(actual).toBe(target);
        expect(actualTemplate).toBe(template);
        events.push(`${name}:spawn`);
      },
      onLogicalConsume: (actual) => {
        expect(actual).toBe(target);
        events.push(`${name}:consume`);
      },
      onSimReset: () => events.push(`${name}:reset`),
    });
    emitLogicalSpawn(scope, target, template);
    emitLogicalConsume(scope, target);
    emitSimReset(scope);
    expect(events).toEqual(['a:spawn', 'b:spawn', 'a:consume', 'b:consume', 'a:reset', 'b:reset']);
  });

  it('installs once per reference and removes only the exact reference', () => {
    const onSimReset = vi.fn();
    const a = install({ onSimReset });
    const b = install({ onSimReset });
    installMuLifecycleHooks(scope, a);
    uninstallMuLifecycleHooks(scope, { onSimReset });
    emitSimReset(scope);
    expect(onSimReset).toHaveBeenCalledTimes(2);
    uninstallMuLifecycleHooks(scope, a);
    uninstallMuLifecycleHooks(scope, a);
    emitSimReset(scope);
    expect(onSimReset).toHaveBeenCalledTimes(3);
    uninstallMuLifecycleHooks(scope, b);
    emitSimReset(scope);
    expect(onSimReset).toHaveBeenCalledTimes(3);
  });

  it('latches consume before callbacks, and a new spawn re-arms a restored MU', () => {
    const target = mu();
    const consume = vi.fn((actual: LogicalMU) => emitLogicalConsume(scope, actual));
    install({ onLogicalConsume: consume });
    emitLogicalConsume(scope, target);
    emitLogicalConsume(scope, target);
    emitSimReset(scope);
    emitLogicalConsume(scope, target);
    expect(consume).toHaveBeenCalledTimes(1);
    emitLogicalSpawn(scope, target, target.node);
    emitLogicalConsume(scope, target);
    expect(consume).toHaveBeenCalledTimes(2);
  });

  it('consumes passive load trees once, including a load reached by another path', () => {
    const load = mu(2);
    const carrier = { ...mu(), loadedMus: [load] };
    const consume = vi.fn();
    install({ onLogicalConsume: consume });
    emitLogicalConsume(scope, carrier);
    emitLogicalConsume(scope, load);
    expect(consume.mock.calls.map(([actual]) => actual.id)).toEqual([1, 2]);
  });

  it('permits uninstall during dispatch and defers new installations to the next event', () => {
    const events: string[] = [];
    const removed: MuLifecycleHooks = { onSimReset: () => events.push('removed') };
    const added: MuLifecycleHooks = { onSimReset: () => events.push('added') };
    install({ onSimReset: () => {
      events.push('first');
      uninstallMuLifecycleHooks(scope, removed);
      install(added);
    } });
    install(removed);
    emitSimReset(scope);
    expect(events).toEqual(['first']);
    emitSimReset(scope);
    expect(events).toEqual(['first', 'first', 'added']);
  });

  it('delivers spawn and consume exactly once over 10,000 independent lifecycles', () => {
    let spawns = 0;
    let consumes = 0;
    install({ onLogicalSpawn: () => spawns++, onLogicalConsume: () => consumes++ });
    for (let id = 1; id <= 10_000; id++) {
      const target = mu(id);
      emitLogicalSpawn(scope, target, target.node);
      emitLogicalConsume(scope, target);
      emitLogicalConsume(scope, target);
    }
    expect([spawns, consumes]).toEqual([10_000, 10_000]);
  });
});
