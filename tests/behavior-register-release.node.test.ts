// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { BehaviorManager, type Behavior } from '../src/core/behaviors';
import * as behaviorRuntime from '../src/core/behavior-runtime';
import { generatedSignalRemoval, removeGeneratedSignals } from '../src/core/behavior-generated-signals';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { PluginContextImpl, type PluginContext } from '../src/core/rv-plugin-context';
import { PluginHost, callPlugin } from '../src/core/viewer/rv-viewer-plugin-host';
import { ModeManager } from '../src/core/rv-mode-manager';
import { ContextMenuStore } from '../src/core/hmi/context-menu-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { StatisticsManager } from '../src/core/material-flow/rv-statistics-manager';
import { defineLibraryComponent } from '../src/behaviors/_shared/define-library-component';
import ConveyorBehavior from '../src/behaviors/Conveyor';

const TYPE = 'RegisterReleaseFixture';
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function node(name: string, extras: Record<string, unknown> = {}): Object3D {
  const result = new Object3D();
  result.name = name;
  result.userData.realvirtual = extras;
  return result;
}

function fixture(modelUrl = 'unrelated-scene.glb', withRemover = true) {
  const root = node('Scene');
  const a = node('UnrelatedA', { [TYPE]: {} });
  const b = node('UnrelatedB', { [TYPE]: {} });
  root.add(a, b);
  const registry = new NodeRegistry();
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const manager = new BehaviorManager();
  const signalStore = new SignalStore();
  signalStore.register('Control', 'Control', false, 'PLCOutputBool');
  const statisticsManager = new StatisticsManager();
  const host = Object.assign(new EventEmitter<ViewerEvents>(), {
    behaviors: manager, signalStore, registry, statisticsManager,
    contextMenu: new ContextMenuStore(), drives: [],
  });
  cleanups.push(manager.attach(host, () => root, () => modelUrl));
  const register = (id: string, behavior: Behavior, remover = withRemover ? removeGeneratedSignals : undefined) =>
    manager.register(id, behavior, { remover });
  return { root, a, b, host, manager, register, signalStore, registry, statisticsManager,
    load: () => host.emit('model-logic-activated', undefined) };
}

/** Use the real library adapter, including its statistics onDispose hook. */
function adapter() {
  const teardown = vi.fn(), disposed = vi.fn(), signal = vi.fn(), event = vi.fn(), tick = vi.fn();
  const library = defineLibraryComponent({
    type: TYPE, kind: 'station', models: ['Fixture_*'], schema: {},
    continuous: { teardown },
  });
  const bind = vi.fn<Behavior['bind']>(rv => {
    library.bind(rv);
    rv.signal(`${rv.root.name}.Ready`, { type: 'PLCInputBool', initialValue: false });
    rv.signals.on('/Control', value => signal(value));
    rv.on('fixture-event', value => event(value));
    rv.onFixedUpdate(tick);
    rv.contextMenu(rv.root, []);
    rv.onDispose(disposed);
  });
  return { behavior: { ...library, bind }, bind, teardown, disposed, signal, event, tick };
}

describe('BehaviorManager registration lifetime (plugins 1/4)', () => {
  it.each(['unregister', 'register disposer', 'releasePayloadType'] as const)(
    'uses ordinary teardown through %s without an injected remover', releasePath => {
      const f = fixture(undefined, false);
      const release = f.register('lazy', adapter().behavior);
      expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
      const container = f.a.getObjectByName('Signals')!;
      const leaf = container.children[0];
      const path = f.registry.getPathForNode(leaf)!;
      const value = f.signalStore.getByPath(path);
      const records = f.a.userData.realvirtual.__BehaviorSignals;
      expect(value).toBeDefined();
      const unregister = vi.spyOn(f.signalStore, 'unregisterPath');
      if (releasePath === 'unregister') f.manager.unregister('lazy');
      else if (releasePath === 'register disposer') release();
      else f.manager.releasePayloadType(f.a, TYPE);
      expect(f.manager.activeCount).toBe(0);
      expect(f.a.getObjectByName('Signals')).toBe(container);
      expect(container.children).toEqual([leaf]);
      expect(f.signalStore.getByPath(path)).toEqual(value);
      expect(f.a.userData.realvirtual.__BehaviorSignals).toBe(records);
      expect(unregister).not.toHaveBeenCalled();
      expect(f.registry.getNode(path)).toBeFalsy();
    },
  );

  it.each(['unregister', 'register disposer', 'releasePayloadType'] as const)(
    'keeps a plain entry independent of another entry owning a remover through %s (H1a)', releasePath => {
      const f = fixture(undefined, false);
      const owned = vi.fn(removeGeneratedSignals);
      f.register('storage', { models: [], type: 'Other', bind() {} }, owned);
      const release = f.register('plain', adapter().behavior);
      expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
      const container = f.a.getObjectByName('Signals');
      const declarations = f.a.userData.realvirtual.__BehaviorSignals;
      const path = 'UnrelatedA/Signals/UnrelatedA.Ready';
      const value = f.signalStore.getByPath(path);
      if (releasePath === 'unregister') f.manager.unregister('plain');
      else if (releasePath === 'register disposer') release();
      else f.manager.releasePayloadType(f.a, TYPE);
      expect(f.a.getObjectByName('Signals')).toBe(container);
      expect(f.a.userData.realvirtual.__BehaviorSignals).toBe(declarations);
      expect(f.signalStore.getByPath(path)).toEqual(value);
      expect(f.registry.getNode(path)).toBeFalsy();
      expect(owned).not.toHaveBeenCalled();
    },
  );

  it('keeps HEAD append behavior on rebind when a plugin omits the remover (M1)', () => {
    const f = pluginFixture(false), context = f.context.forPlugin('plain');
    cleanups.push(() => context.releaseBehaviors());
    let container: Object3D | undefined;
    const preserved: unknown[] = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      context.registerBehavior('plain', adapter().behavior);
      expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
      expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(cycle + 1);
      for (const [index, record] of preserved.entries()) {
        expect(f.a.userData.realvirtual.__BehaviorSignals[index]).toBe(record);
      }
      preserved.push(f.a.userData.realvirtual.__BehaviorSignals[cycle]);
      const signals = f.a.getObjectByName('Signals')!;
      container ??= signals;
      expect(signals).toBe(container);
      expect(signals.children).toHaveLength(1);
      const declarations = f.a.userData.realvirtual.__BehaviorSignals;
      f.host.emit('plugins-changed', { id: 'plain', kind: 'user-disabled' });
      expect(f.a.getObjectByName('Signals')).toBe(container);
      expect(f.a.userData.realvirtual.__BehaviorSignals).toBe(declarations);
      expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(cycle + 1);
      expect(f.signalStore.getByPath('UnrelatedA/Signals/UnrelatedA.Ready')).toBeDefined();
    }
  });

  it('preserves plain declaration records across rebinds while another bind claims the same signal (M1)', () => {
    const f = fixture(undefined, false);
    f.a.userData.realvirtual.Other = {};
    for (const type of [TYPE, 'Other']) f.register(type, {
      type, models: [], bind: rv => rv.signal('Shared', { type: 'PLCInputBool', initialValue: false }),
    });
    expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
    expect(f.manager.bindPayloadType(f.a, 'Other')).toBe(true);
    expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(2);
    const shared = f.a.getObjectByName('Shared');
    for (let cycle = 0; cycle < 3; cycle++) {
      expect(f.manager.releasePayloadType(f.a, TYPE)).toBe(true);
      f.a.userData.realvirtual = structuredClone(f.a.userData.realvirtual);
      const records = [...f.a.userData.realvirtual.__BehaviorSignals];
      expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
      expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(cycle + 3);
      records.forEach((record, index) => expect(f.a.userData.realvirtual.__BehaviorSignals[index]).toBe(record));
      expect(f.a.getObjectByName('Shared')).toBe(shared);
      expect(f.manager.activeCount).toBe(2);
    }
  });

  it('reconciles only its own preserved records after extras cloning, even with identical Name/Type (M1/H1c)', () => {
    const f = fixture();
    f.a.userData.realvirtual.Other = {};
    for (const type of ['Other', TYPE]) f.register(type, {
      type, models: [], bind: rv => rv.signal('Shared', { type: 'PLCInputBool', initialValue: type === TYPE }),
    });
    f.manager.bindPayloadType(f.a, 'Other');
    f.manager.bindPayloadType(f.a, TYPE);
    expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(2);
    const otherRecord = structuredClone(f.a.userData.realvirtual.__BehaviorSignals[0]);
    const shared = f.a.getObjectByName('Shared');
    for (let cycle = 0; cycle < 3; cycle++) {
      f.manager.disposeAll(); // Ordinary teardown preserves both owners' records.
      f.a.userData.realvirtual = structuredClone(f.a.userData.realvirtual);
      const stale = f.a.userData.realvirtual.__BehaviorSignals[1];
      expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
      const records = f.a.userData.realvirtual.__BehaviorSignals;
      expect(records).toHaveLength(2);
      expect(records[0]).toEqual(otherRecord);
      expect(records[1]).not.toBe(stale);
      expect(records[1].InitialValue).toBe(true);
      expect(f.a.getObjectByName('Shared')).toBe(shared);
      expect(f.manager.activeCount).toBe(1);
    }
    expect(f.manager.bindPayloadType(f.a, 'Other')).toBe(true);
    expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(2);
    const typeRecord = structuredClone(f.a.userData.realvirtual.__BehaviorSignals[0]);
    expect(f.manager.releasePayloadType(f.a, 'Other')).toBe(true);
    expect(f.a.userData.realvirtual.__BehaviorSignals).toEqual([typeRecord]);
    expect(f.a.getObjectByName('Shared')).toBe(shared);
    expect(f.manager.releasePayloadType(f.a, TYPE)).toBe(true);
    expect(f.a.userData.realvirtual.__BehaviorSignals).toBeUndefined();
    expect(f.a.getObjectByName('Signals')).toBeUndefined();
  });

  it.each(['applyKinematicsSpec', 'registry.register'] as const)(
    'keeps a remover entry\'s preserved records when rebind fails in %s (M1)', failure => {
      const f = fixture(), disposed = vi.fn();
      const remover = vi.fn(removeGeneratedSignals);
      f.register('storage-like', { type: TYPE, models: [], bind: rv => {
        rv.signal('Ready', { type: 'PLCInputBool', initialValue: false });
        rv.onDispose(disposed);
      } }, remover);
      expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
      f.manager.disposeAll();
      disposed.mockClear();
      const records = f.a.userData.realvirtual.__BehaviorSignals;
      const previous = [...records];
      const snapshot = structuredClone(records);
      const fail = () => { throw new Error('rebind failed'); };
      const failingStep = failure === 'applyKinematicsSpec'
        ? vi.spyOn(behaviorRuntime, 'applyKinematicsSpec').mockImplementationOnce(fail)
        : vi.spyOn(f.registry, 'register').mockImplementationOnce(fail);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(false);
      expect(failingStep).toHaveBeenCalledOnce();
      expect(f.a.userData.realvirtual.__BehaviorSignals).toBe(records);
      expect(records.slice(0, previous.length)).toEqual(snapshot);
      previous.forEach((record, index) => expect(records[index]).toBe(record));
      expect(records).toHaveLength(previous.length + (failure === 'registry.register' ? 1 : 0));
      expect(f.manager.activeCount).toBe(0);
      expect(disposed).toHaveBeenCalledOnce();
      expect(remover).not.toHaveBeenCalled();
    },
  );

  it('releases newest-first entries with only their own remover (H1b)', () => {
    const f = fixture(undefined, false);
    const first = vi.fn(removeGeneratedSignals), second = vi.fn(removeGeneratedSignals);
    f.b.userData.realvirtual = { Other: {} };
    const releaseFirst = f.register('first', adapter().behavior, first);
    const releaseSecond = f.register('second', { models: [], type: 'Other', bind: rv => {
      rv.signal('Second.Ready', { type: 'PLCInputBool', initialValue: false });
    } }, second);
    expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
    expect(f.manager.bindPayloadType(f.b, 'Other')).toBe(true);
    releaseSecond(); releaseSecond();
    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    expect(f.a.getObjectByName('Signals')).toBeDefined();
    expect(f.b.getObjectByName('Signals')).toBeUndefined();
    expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(1);
    expect(f.signalStore.getByPath('UnrelatedA/Signals/UnrelatedA.Ready')).toBeDefined();
    releaseFirst(); releaseFirst();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(f.a.getObjectByName('Signals')).toBeUndefined();
    for (const root of [f.a, f.b]) expect(root.userData.realvirtual.__BehaviorSignals).toBeUndefined();
    expect(f.signalStore.getByPath('UnrelatedA/Signals/UnrelatedA.Ready')).toBeUndefined();
    expect(f.signalStore.getByPath('UnrelatedB/Signals/Second.Ready')).toBeUndefined();
  });

  it('uses synchronous rollback without calling the optional feature remover (L5)', () => {
    const f = fixture(undefined, false), remover = vi.fn(removeGeneratedSignals);
    const disposed = vi.fn();
    f.register('failing', { type: TYPE, models: [], bind: rv => {
      rv.signal('Partial', { type: 'PLCInputBool', initialValue: false });
      rv.onDispose(disposed);
    } }, remover);
    vi.spyOn(f.registry, 'register').mockImplementationOnce(() => { throw new Error('registration failed'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(false);
    expect(remover).not.toHaveBeenCalled();
    expect(disposed).toHaveBeenCalledOnce();
    expect(f.registry.getNode('UnrelatedA/Signals/Partial')).toBeFalsy();
    expect(f.registry.getNode('UnrelatedA/Signals')).toBeFalsy();
    expect(f.a.getObjectByName('Partial')).toBeDefined();
    expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(1);
    expect(f.signalStore.getByPath('UnrelatedA/Signals/Partial')).toBeDefined();
  });

  it('binds/releases only the requested payload, removes generated Signals, and rebinds current props (R2)', () => {
    const f = fixture(), behavior = adapter();
    const versions: number[] = [];
    f.a.userData.realvirtual[TYPE].Version = 1;
    f.register('lazy', { ...behavior.behavior, bind: rv => {
      versions.push(rv.root.userData.realvirtual[TYPE].Version);
      behavior.behavior.bind(rv);
    } });
    expect(f.manager.bindPayloadType(f.a, 'Unregistered')).toBe(false);
    expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
    expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(false);
    expect(f.manager.activeCount).toBe(1);
    expect(f.a.getObjectByName('Signals')).toBeDefined();
    expect(f.b.getObjectByName('Signals')).toBeUndefined();
    expect(f.manager.releasePayloadType(f.a, 'Unregistered')).toBe(false);
    expect(f.manager.releasePayloadType(f.a, TYPE)).toBe(true);
    expect(f.manager.releasePayloadType(f.a, TYPE)).toBe(false);
    expect(f.manager.activeCount).toBe(0);
    expect(behavior.teardown).toHaveBeenCalledOnce();
    expect(f.a.getObjectByName('Signals')).toBeUndefined();
    expect(f.a.userData.realvirtual.__BehaviorSignals).toBeUndefined();
    expect(f.registry.getNode('UnrelatedA/Signals')).toBeFalsy();
    expect(f.registry.getNode('UnrelatedA/Signals/UnrelatedA.Ready')).toBeFalsy();
    expect(f.signalStore.getByPath('UnrelatedA/Signals/UnrelatedA.Ready')).toBeUndefined();
    expect(f.signalStore.listenerCount('Control')).toBe(0);
    expect(f.statisticsManager.size).toBe(0);
    f.a.userData.realvirtual[TYPE].Version = 2;
    expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
    expect(versions).toEqual([1, 2]);
    expect(f.manager.activeCount).toBe(1);
    const signals = f.a.getObjectByName('Signals');
    f.host.emit('model-cleared');
    // Model clear keeps the scene hierarchy, as HEAD did; only feature-driven
    // release above removes generated nodes from a still-editable document.
    expect(f.a.getObjectByName('Signals')).toBe(signals);
    expect(f.registry.getNode('UnrelatedA/Signals')).toBeFalsy();
    expect(behavior.teardown).toHaveBeenCalledTimes(2);
  });

  it.each(['model-cleared', 'disposeAll', 'disposeObject', 'disposeBindsUnder', 'replace-id', 'replace-type'] as const)(
    'preserves Conveyor generated nodes, store paths and declarations on %s (HEAD compatibility)', teardown => {
      const f = fixture(), disposed = vi.fn();
      const placement = node('Conveyor_Placement', { LayoutObject: {}, Conveyor: {} });
      f.root.add(placement);
      f.registry.registerNode(NodeRegistry.computeNodePath(placement), placement);
      f.register('conveyor', { ...ConveyorBehavior, bind: rv => {
        // The real adapter declares Flow signals before resolving mechanical
        // nodes. No belt motion is needed to exercise manager-owned teardown.
        ConveyorBehavior.bind(rv);
        rv.onDispose(disposed);
      } });
      f.manager.dispatchPlaced(placement);
      expect(f.manager.activeCount).toBe(1);
      const container = placement.getObjectByName('Signals')!;
      expect(container).toBeDefined();
      const containerPath = f.registry.getPathForNode(container)!;
      expect(containerPath).toBeTruthy();
      const leaves = [...container.children];
      expect(leaves.length).toBeGreaterThan(0);
      const paths = leaves.map(leaf => f.registry.getPathForNode(leaf)!);
      const values = paths.map(path => {
        expect(path).toBeTruthy();
        expect(f.registry.getNode(path)).toBeTruthy();
        const value = f.signalStore.getByPath(path);
        expect(value).not.toBeUndefined();
        return value;
      });
      const declarations = placement.userData.realvirtual.__BehaviorSignals;
      expect(declarations.length).toBeGreaterThan(0);
      const records = [...declarations];
      const unregister = vi.spyOn(f.signalStore, 'unregisterPath');

      // Placement removal uses disposeObject/disposeBindsUnder. These, model
      // clear and registration replacement must match HEAD: registry removal,
      // no scene/store/extras edit. Explicit release is tested separately.
      if (teardown === 'model-cleared') f.host.emit('model-cleared');
      else if (teardown === 'disposeAll') f.manager.disposeAll();
      else if (teardown === 'replace-id') f.register('conveyor', ConveyorBehavior);
      else if (teardown === 'replace-type') f.register('replacement-conveyor', ConveyorBehavior);
      else f.manager[teardown](placement);

      expect(f.manager.activeCount).toBe(0);
      expect(disposed).toHaveBeenCalledOnce();
      expect(f.registry.getNode(containerPath)).toBeFalsy();
      for (const path of paths) expect(f.registry.getNode(path)).toBeFalsy();
      expect(placement.getObjectByName('Signals')).toBe(container);
      expect(container.parent).toBe(placement);
      expect(container.children).toEqual(leaves);
      expect(paths.map(path => f.signalStore.getByPath(path))).toEqual(values);
      expect(unregister).not.toHaveBeenCalled();
      expect(placement.userData.realvirtual.__BehaviorSignals).toBe(declarations);
      expect(declarations).toEqual(records);
    },
  );

  it.each([
    ['store.register', 'authored', true], ['registry.register', 'authored', true],
    ['store.register', 'generated', true], ['registry.register', 'generated', true],
    ['store.register', 'authored', false], ['registry.register', 'authored', false],
    ['store.register', 'generated', false], ['registry.register', 'generated', false],
  ] as const)(
    'rolls back generated-signal users and bind resources when %s throws with a %s container (remover: %s, L1)', (failure, containerKind, withRemover) => {
      const f = fixture(undefined, withRemover), disposed = vi.fn();
      f.a.userData.realvirtual.Other = {};
      const containerPath = 'UnrelatedA/Signals'; // registry paths start below the scene root
      if (containerKind === 'authored') {
        const container = node('Signals');
        f.a.add(container);
        f.registry.registerNode(containerPath, container);
      }
      f.register('owner', { type: TYPE, models: [], bind: rv => {
        rv.signal('Shared', { type: 'PLCInputBool', initialValue: false });
      } }, removeGeneratedSignals);
      f.register('failing', { type: 'Other', models: [], bind: rv => {
        rv.onDispose(disposed);
        rv.signals.on('/Control', () => {});
        rv.signal('Shared', { type: 'PLCInputBool', initialValue: false });
        rv.signal('Failing', { type: 'PLCInputBool', initialValue: false });
      } });
      expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
      const shared = f.a.getObjectByName('Shared');
      expect(shared).toBeDefined();
      const container = f.a.getObjectByName('Signals')!;
      const authored = node('Authored', { PLCInputBool: { Name: 'Authored', Status: { Value: false } } });
      container.add(authored);
      f.registry.registerNode(`${containerPath}/Authored`, authored);
      f.registry.register('PLCInputBool', `${containerPath}/Authored`, { signalName: 'Authored' });
      expect(f.registry.getNode(`${containerPath}/Shared`)).toBe(shared);
      expect(f.registry.getNode(`${containerPath}/Authored`)).toBe(authored);
      if (failure === 'store.register') {
        const original = f.signalStore.register.bind(f.signalStore);
        vi.spyOn(f.signalStore, 'register').mockImplementationOnce(original).mockImplementationOnce(() => {
          throw new Error('registration failed');
        });
      } else {
        const original = f.registry.register.bind(f.registry);
        vi.spyOn(f.registry, 'register').mockImplementationOnce(original).mockImplementationOnce(() => {
          throw new Error('registration failed');
        });
      }
      vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(f.manager.bindPayloadType(f.a, 'Other')).toBe(false);
      expect(f.manager.activeCount).toBe(1);
      expect(disposed).toHaveBeenCalledOnce();
      expect(f.signalStore.listenerCount('Control')).toBe(0);
      expect(f.a.getObjectByName('Shared')).toBe(shared);
      expect(f.registry.getNode(containerPath)).toBe(container);
      expect(f.registry.getNode(`${containerPath}/Shared`)).toBe(shared);
      expect(f.registry.getNode(`${containerPath}/Authored`)).toBe(authored);
      expect(f.registry.getNode(`${containerPath}/Failing`)).toBeFalsy();
      // Rollback preserves partial scene/store/extras, but unregisters only
      // unshared generated leaves and retains no phantom user of Shared.
      expect(f.a.getObjectByName('Failing')).toBeDefined();
      // A leaked user after rollback (with either policy) would prevent the
      // owning entry from removing Shared on its final release.
      f.manager.releasePayloadType(f.a, TYPE);
      expect(f.a.getObjectByName('Shared')).toBeUndefined();
      expect(f.signalStore.getByPath('UnrelatedA/Signals/Shared')).toBeUndefined();
    },
  );

  it('removes only the released declaration keys after extras are cloned (L4)', () => {
    const f = fixture();
    f.a.userData.realvirtual.Other = {};
    for (const type of [TYPE, 'Other']) f.register(type, { type, models: [], bind: rv => {
      rv.signal('Shared', { type: 'PLCInputBool', initialValue: false });
      rv.signal(type, { type: 'PLCInputBool', initialValue: false });
    } });
    expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
    expect(f.manager.bindPayloadType(f.a, 'Other')).toBe(true);
    const otherRecords = structuredClone(f.a.userData.realvirtual.__BehaviorSignals.slice(2));
    f.a.userData.realvirtual = structuredClone(f.a.userData.realvirtual);
    f.manager.releasePayloadType(f.a, TYPE);
    expect(f.a.userData.realvirtual.__BehaviorSignals).toEqual(otherRecords);
    expect(f.a.getObjectByName('Shared')).toBeDefined();
    expect(f.a.getObjectByName('Other')).toBeDefined();
    f.manager.releasePayloadType(f.a, 'Other');
    expect(f.a.userData.realvirtual.__BehaviorSignals).toBeUndefined();
    expect(f.a.getObjectByName('Signals')).toBeUndefined();
  });

  it('coalesces hierarchy refresh and signal-index rebuild after generated nodes are removed (L3)', async () => {
    const f = fixture();
    const refreshEditableNodes = vi.fn();
    Object.assign(f.host, { getPlugin: () => ({ refreshEditableNodes }) });
    f.register('lazy', adapter().behavior);
    f.load();
    await Promise.resolve();
    refreshEditableNodes.mockClear();
    const index = vi.spyOn(f.signalStore, 'buildIndex');
    f.manager.releasePayloadType(f.a, TYPE);
    f.manager.releasePayloadType(f.b, TYPE);
    expect(refreshEditableNodes).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(refreshEditableNodes).toHaveBeenCalledOnce();
    expect(index).toHaveBeenCalledOnce();
  });

  it('preserves authored Signals and shared generated leaves when releasing one payload (R2)', () => {
    const f = fixture();
    const container = node('Signals'), authored = node('Authored', { PLCInputBool: { Name: 'Authored' } });
    f.a.add(container); container.add(authored);
    f.registry.registerNode('UnrelatedA/Signals', container);
    f.registry.registerNode('UnrelatedA/Signals/Authored', authored);
    f.a.userData.realvirtual.Other = {};
    for (const type of [TYPE, 'Other']) f.register(type, {
      type, models: [], bind: rv => { rv.signal('Shared', { type: 'PLCInputBool', initialValue: false }); },
    });
    expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
    expect(f.manager.bindPayloadType(f.a, 'Other')).toBe(true);
    const shared = container.getObjectByName('Shared');
    expect(shared).toBeDefined();
    f.manager.releasePayloadType(f.a, TYPE);
    expect(container.getObjectByName('Shared')).toBe(shared);
    f.manager.releasePayloadType(f.a, 'Other');
    expect(container.getObjectByName('Shared')).toBeUndefined();
    expect(f.a.getObjectByName('Signals')).toBe(container);
    expect(f.registry.getNode('UnrelatedA/Signals/Authored')).toBe(authored);
  });

  it.each(['unregister', 'register disposer'] as const)('unbinds every payload context and removes generated signals through %s', releasePath => {
    const f = fixture(), behavior = adapter();
    const menuOff = vi.spyOn(f.host.contextMenu, 'unregister');
    const release = f.register('lazy', behavior.behavior);
    f.load();
    expect(f.manager.getActiveBinds().map(bind => bind.nodePath?.split('/').pop())).toEqual(['UnrelatedA', 'UnrelatedB']);
    expect(f.signalStore.listenerCount('Control')).toBe(2);
    expect(f.statisticsManager.size).toBe(2);
    expect(f.registry.getNode('UnrelatedA/Signals/UnrelatedA.Ready')).toBeTruthy();
    f.signalStore.createWriter('test:fixture', 'plugin').set('Control', true);
    f.host.emit('fixture-event');
    f.manager.tick(1 / 60);
    expect(behavior.signal).toHaveBeenCalledTimes(2);
    expect(behavior.event).toHaveBeenCalledTimes(2);
    expect(behavior.tick).toHaveBeenCalledTimes(2);

    if (releasePath === 'unregister') expect(f.manager.unregister('lazy')).toBe(true);
    else { release(); release(); }
    expect(f.manager.activeCount).toBe(0);
    expect(f.manager.count).toBe(0);
    expect(f.manager.ids()).toEqual([]);
    expect(f.signalStore.stats().listeners).toBe(0);
    expect(f.signalStore.listenerCounts().size).toBe(0);
    expect(f.statisticsManager.size).toBe(0);
    expect(f.registry.getNode('UnrelatedA/Signals')).toBeFalsy();
    expect(f.registry.getNode('UnrelatedB/Signals')).toBeFalsy();
    for (const root of [f.a, f.b]) {
      expect(f.registry.getNode(`${root.name}/Signals/${root.name}.Ready`)).toBeFalsy();
      expect(root.getObjectByName('Signals')).toBeUndefined();
      expect(root.userData.realvirtual.__BehaviorSignals).toBeUndefined();
      expect(f.signalStore.getByPath(`${root.name}/Signals/${root.name}.Ready`)).toBeUndefined();
    }
    expect(behavior.teardown).toHaveBeenCalledTimes(2);
    expect(behavior.disposed).toHaveBeenCalledTimes(2);
    expect(menuOff).toHaveBeenCalledTimes(2);
    f.signalStore.createWriter('test:fixture', 'plugin').set('Control', false);
    f.host.emit('fixture-event');
    f.manager.tick(1 / 60);
    expect(behavior.signal).toHaveBeenCalledTimes(2);
    expect(behavior.event).toHaveBeenCalledTimes(2);
    expect(behavior.tick).toHaveBeenCalledTimes(2);

    // A retained byType entry would bind these payloads on the next load.
    f.load();
    expect(f.manager.activeCount).toBe(0);
    expect(behavior.bind).toHaveBeenCalledTimes(2);
    expect(f.manager.unregister('lazy')).toBe(false);
  });

  it('keeps unrelated live binds and registrations when one behavior is removed', () => {
    const f = fixture(), behavior = adapter(), otherDispose = vi.fn();
    f.register('lazy', behavior.behavior);
    f.register('other', { models: ['*'], bind: rv => rv.onDispose(otherDispose) });
    f.load();
    expect(f.manager.activeCount).toBe(3);
    f.manager.unregister('lazy');
    expect(f.manager.ids()).toEqual(['other']);
    expect(f.manager.getActiveBinds().map(bind => bind.behaviorId)).toEqual(['other']);
    expect(otherDispose).not.toHaveBeenCalled();
  });

  it('returns an idempotent disposer, including after model clear and registry clear', () => {
    const f = fixture(), behavior = adapter();
    const release = f.register('lazy', behavior.behavior);
    f.load();
    f.host.emit('model-cleared');
    expect(f.manager.count).toBe(1);
    expect(behavior.disposed).toHaveBeenCalledTimes(2);
    release(); release();
    expect(f.manager.count).toBe(0);
    expect(behavior.disposed).toHaveBeenCalledTimes(2);
    const stale = f.register('lazy', behavior.behavior);
    f.manager.clearRegistry();
    const current = f.register('lazy', behavior.behavior);
    stale();
    expect(f.manager.ids()).toEqual(['lazy']);
    current(); current();
    expect(f.manager.count).toBe(0);
  });

  it.each(['same-id', 'same-type', 'changed-type'] as const)('keeps only the HMR replacement (%s) when the old disposer runs', replacement => {
    const f = fixture(), previous = adapter(), next = adapter();
    const releaseOld = f.register('lazy', previous.behavior);
    f.load();
    const nextId = replacement === 'same-type' ? 'renamed-module' : 'lazy';
    const nextBehavior = replacement === 'changed-type'
      ? { ...next.behavior, type: undefined, models: ['*'] } : next.behavior;
    const releaseNew = f.register(nextId, nextBehavior);
    expect(previous.disposed).toHaveBeenCalledTimes(2);
    expect(f.manager.activeCount).toBe(0);
    expect(f.manager.ids()).toEqual([nextId]);
    f.load();
    const bound = replacement === 'changed-type' ? 1 : 2;
    expect(next.bind).toHaveBeenCalledTimes(bound);
    releaseOld(); releaseOld();
    expect(f.manager.ids()).toEqual([nextId]);
    expect(f.manager.activeCount).toBe(bound);
    expect(next.disposed).not.toHaveBeenCalled();
    releaseNew();
    expect(next.disposed).toHaveBeenCalledTimes(bound);
    expect(f.signalStore.stats().listeners).toBe(0);
  });

  it('removes name-glob matching from model load, triggerLoad and dispatchPlaced', () => {
    const f = fixture('Fixture_Model.glb'), bind = vi.fn();
    f.register('glob', { models: ['Fixture_*'], bind });
    expect(f.manager.unregister('glob')).toBe(true);
    f.load();
    f.manager.triggerLoad(f.host, f.root, 'Fixture_Model');
    f.manager.dispatchPlaced(node('Fixture_Placement', { LayoutObject: {} }));
    expect(bind).not.toHaveBeenCalled();
    expect(f.manager.activeCount).toBe(0);
  });

  it('rebinds an existing placement after release without duplicating its other binds', () => {
    const f = fixture(), behavior = adapter(), otherBind = vi.fn();
    const placement = node('Fixture_Placement', { LayoutObject: {}, [TYPE]: {} });
    f.root.add(placement);
    f.registry.registerNode('Scene/Fixture_Placement', placement);
    f.register('other', { models: ['Fixture_*'], bind: otherBind });
    const release = f.register('lazy', behavior.behavior);
    f.manager.dispatchPlaced(placement);
    expect(f.manager.activeCount).toBe(2);
    release();
    expect(f.manager.activeCount).toBe(1);
    f.register('lazy', behavior.behavior);
    f.manager.dispatchPlaced(placement);
    expect(behavior.bind).toHaveBeenCalledTimes(2);
    expect(otherBind).toHaveBeenCalledOnce();
    expect(f.manager.activeCount).toBe(2);
    f.manager.disposeObject(placement);
    expect(f.manager.activeCount).toBe(0);
    expect(f.statisticsManager.size).toBe(0);
    expect(f.signalStore.stats().listeners).toBe(0);
  });

  it('also releases contexts created through triggerLoad', () => {
    const f = fixture(), disposed = vi.fn();
    const release = f.register('glob', { models: ['Fixture_*'], bind: rv => rv.onDispose(disposed) });
    f.manager.triggerLoad(f.host, f.root, 'Fixture_Model');
    expect(f.manager.activeCount).toBe(1);
    release(); release();
    expect(disposed).toHaveBeenCalledOnce();
    expect(f.manager.activeCount).toBe(0);
  });

  it('returns a harmless release for malformed registrations', () => {
    const manager = new BehaviorManager();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // @ts-expect-error invalid behavior shape
    const release = manager.register('bad', {});
    release(); release();
    expect(manager.count).toBe(0);
  });
});

function pluginFixture(withRemover = true) {
  const f = fixture(undefined, withRemover);
  const viewer = Object.assign(f.host, {
    _plugins: [] as RVViewerPlugin[], _beforeFramePlugins: [], _renderPlugins: [],
    _disabledIds: new Set<string>(), _missedModelLoad: new Set<string>(), _modelLoadedIds: new Set<string>(),
    _lastLoadResult: null, _invalidatePluginSnapshots: () => {}, _recomputePhysicsPluginActive: () => {},
    uiRegistry: { unregister: vi.fn() },
  });
  const context = new PluginContextImpl(viewer as never);
  const pluginHost = new PluginHost(Object.assign(viewer, { _pluginContext: context }) as never, callPlugin);
  return { ...f, viewer, context, pluginHost };
}

describe('PluginContext behavior registration lifetime (plugins 1/4/9, tier-boundary 7)', () => {
  it('accepts only an opaque core capability in the plugin API (M3)', () => {
    const f = pluginFixture(false), context: PluginContext = f.context.forPlugin('owner');
    cleanups.push(() => (context as PluginContextImpl).releaseBehaviors());
    if (false) {
      // @ts-expect-error Plugins cannot supply a callback receiving core bookkeeping.
      context.registerBehavior!('raw', adapter().behavior, removeGeneratedSignals);
      // @ts-expect-error Plugins cannot construct a core capability structurally.
      context.registerBehavior!('forged', adapter().behavior, {});
      // @ts-expect-error The capability does not expose the manager callback.
      generatedSignalRemoval({}, [], {});
    }
    context.registerBehavior!('lazy', adapter().behavior, generatedSignalRemoval);
    expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
    (context as PluginContextImpl).releaseBehaviors();
    expect(f.a.getObjectByName('Signals')).toBeUndefined();
  });

  it('scopes capabilities to plugin entries when owners release newest-first (H1/L4)', () => {
    const f = pluginFixture(false);
    const first = f.context.forPlugin('first'), second = f.context.forPlugin('second');
    cleanups.push(() => { first.releaseBehaviors(); second.releaseBehaviors(); });
    f.b.userData.realvirtual = { Other: {} };
    first.registerBehavior('first', adapter().behavior, generatedSignalRemoval);
    second.registerBehavior('second', { models: [], type: 'Other', bind: rv => {
      rv.signal('Second.Ready', { type: 'PLCInputBool', initialValue: false });
    } }, generatedSignalRemoval);
    f.manager.bindPayloadType(f.a, TYPE);
    f.manager.bindPayloadType(f.b, 'Other');
    second.releaseBehaviors();
    expect(f.a.getObjectByName('Signals')).toBeDefined();
    expect(f.b.getObjectByName('Signals')).toBeUndefined();
    first.releaseBehaviors();
    expect(f.a.getObjectByName('Signals')).toBeUndefined();
  });

  it('reinstalls the capability per activation without accumulating declaration records (H1c)', () => {
    const f = pluginFixture(false), context = f.context.forPlugin('owner');
    cleanups.push(() => context.releaseBehaviors());
    const register = vi.spyOn(f.manager, 'register');
    let previousRelease = () => {};
    for (let cycle = 0; cycle < 3; cycle++) {
      const release = context.registerBehavior('lazy', adapter().behavior, generatedSignalRemoval);
      expect(f.manager.bindPayloadType(f.a, TYPE)).toBe(true);
      previousRelease();
      expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(1);
      expect(f.a.getObjectByName('Signals')!.children).toHaveLength(1);
      expect(f.manager.activeCount).toBe(1);
      f.host.emit('plugins-changed', { id: 'owner', kind: 'user-disabled' });
      context.releaseBehaviors(); release();
      expect(f.a.userData.realvirtual.__BehaviorSignals).toBeUndefined();
      expect(f.a.getObjectByName('Signals')).toBeUndefined();
      previousRelease = release;
    }
    expect(register).toHaveBeenCalledTimes(3);
    for (const call of register.mock.calls) expect(call[2]?.remover).toBe(removeGeneratedSignals);
  });

  it.each(['throw', 'invalid', 'no-op'] as const)('does not leak a capability when registration is %s (L4)', failure => {
    const f = pluginFixture(false), context = f.context.forPlugin('owner');
    cleanups.push(() => context.releaseBehaviors());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (failure === 'throw') {
      vi.spyOn(f.manager, 'register').mockImplementationOnce(() => { throw new Error('registration failed'); });
      expect(() => context.registerBehavior('bad', adapter().behavior, generatedSignalRemoval)).toThrow('registration failed');
    } else if (failure === 'invalid') {
      // @ts-expect-error Invalid registrations return a harmless disposer.
      context.registerBehavior('bad', {}, generatedSignalRemoval);
    } else {
      vi.spyOn(f.manager, 'register').mockReturnValueOnce(() => {});
      context.registerBehavior('bad', adapter().behavior, generatedSignalRemoval);
    }
    context.registerBehavior('plain', adapter().behavior);
    f.manager.bindPayloadType(f.a, TYPE);
    f.manager.releasePayloadType(f.a, TYPE);
    expect(f.a.getObjectByName('Signals')).toBeDefined();
    expect(f.a.userData.realvirtual.__BehaviorSignals).toHaveLength(1);
  });

  it.each(['disabled', 'user-disabled', 'removed', 'onDeactivate', 'dispose'] as const)(
    'uses the entry capability through live-bind cleanup on %s', method => {
      const f = pluginFixture(false);
      const unregister = vi.spyOn(f.signalStore, 'unregisterPath');
      const plugin: RVViewerPlugin = { id: 'owner', init(_viewer, context) {
        context!.registerBehavior!('lazy', adapter().behavior, generatedSignalRemoval);
      } };
      f.pluginHost.use(plugin); f.load();
      expect(f.a.getObjectByName('Signals')).toBeDefined();
      expect(f.b.getObjectByName('Signals')).toBeDefined();
      if (method === 'dispose' || method === 'onDeactivate') callPlugin(plugin, method);
      else f.host.emit('plugins-changed', { id: 'owner', kind: method });
      expect(unregister).toHaveBeenCalledTimes(2);
      for (const root of [f.a, f.b]) {
        expect(root.getObjectByName('Signals')).toBeUndefined();
        expect(root.userData.realvirtual.__BehaviorSignals).toBeUndefined();
        expect(f.registry.getNode(`${root.name}/Signals/${root.name}.Ready`)).toBeFalsy();
        expect(f.signalStore.getByPath(`${root.name}/Signals/${root.name}.Ready`)).toBeUndefined();
      }
      f.register('plain', adapter().behavior);
      f.manager.bindPayloadType(f.a, TYPE);
      f.manager.releasePayloadType(f.a, TYPE);
      expect(f.a.getObjectByName('Signals')).toBeDefined();
      expect(unregister).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['disabled', 'user-disabled', 'removed'] as const)('releases only the matching plugin on %s and permits reactivation', kind => {
    const f = pluginFixture(), behavior = adapter();
    const context = f.context.forPlugin('owner');
    const other = f.context.forPlugin('other');
    cleanups.push(() => { context.releaseBehaviors(); other.releaseBehaviors(); });
    const release = context.registerBehavior('lazy', behavior.behavior);
    other.registerBehavior('other', { models: ['*'], bind() {} });
    f.load();
    f.host.emit('plugins-changed', { id: 'unrelated', kind });
    expect(f.manager.activeCount).toBe(3);
    f.host.emit('plugins-changed', { id: 'owner', kind });
    expect(f.manager.ids()).toEqual(['other']);
    expect(f.manager.activeCount).toBe(1);
    expect(f.signalStore.stats().listeners).toBe(0);
    expect(f.statisticsManager.size).toBe(0);
    release(); release();
    context.registerBehavior('lazy', behavior.behavior);
    f.load();
    expect(f.manager.activeCount).toBe(3);
  });

  it.each(['dispose', 'onDeactivate'] as const)('releases all registrations through the real plugin host on %s', method => {
    const f = pluginFixture(), behavior = adapter();
    const plugin: RVViewerPlugin = { id: 'owner', init(_viewer, context) {
      context!.registerBehavior!('lazy', behavior.behavior);
      context!.registerBehavior!('glob', { models: ['*'], bind() {} });
    } };
    f.pluginHost.use(plugin);
    f.load();
    expect(f.manager.activeCount).toBe(3);
    // Hooks are deliberately absent: host-owned cleanup must still run.
    callPlugin(plugin, method);
    callPlugin(plugin, method);
    expect(f.manager.count).toBe(0);
    expect(f.manager.activeCount).toBe(0);
    expect(f.signalStore.stats().listeners).toBe(0);
    expect(f.statisticsManager.size).toBe(0);
    expect(behavior.disposed).toHaveBeenCalledTimes(2);
  });

  // A mode hook alone keeps registrations while the plugin remains enabled.
  it('keeps registrations made in init across onModeDeactivate', () => {
    const f = pluginFixture(), behavior = adapter();
    const plugin: RVViewerPlugin = { id: 'owner', init(_viewer, context) {
      context!.registerBehavior!('lazy', behavior.behavior);
    } };
    f.pluginHost.use(plugin);
    f.load();
    const bound = f.manager.activeCount;
    expect(bound).toBeGreaterThan(0);
    callPlugin(plugin, 'onModeDeactivate');
    expect(f.manager.count).toBe(1);
    expect(f.manager.activeCount).toBe(bound);
    expect(behavior.disposed).not.toHaveBeenCalled();
  });

  it('releases behavior registrations even if plugin disposal throws', () => {
    const f = pluginFixture(), behavior = adapter();
    const plugin: RVViewerPlugin = { id: 'owner', init(_viewer, context) {
      context!.registerBehavior!('lazy', behavior.behavior);
    }, dispose() { throw new Error('fixture disposal failure'); } };
    f.pluginHost.use(plugin);
    f.load();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => f.pluginHost.removePlugin('owner')).not.toThrow();
    expect(f.manager.count).toBe(0);
    expect(f.manager.activeCount).toBe(0);
    expect(f.signalStore.stats().listeners).toBe(0);
    expect(f.statisticsManager.size).toBe(0);
  });

  it('does not let an old plugin context release another context\'s replacement', () => {
    const f = pluginFixture(false), previous = adapter(), next = adapter();
    const oldContext = f.context.forPlugin('old-owner'), newContext = f.context.forPlugin('new-owner');
    cleanups.push(() => { oldContext.releaseBehaviors(); newContext.releaseBehaviors(); });
    oldContext.registerBehavior('lazy', previous.behavior, generatedSignalRemoval);
    f.load();
    newContext.registerBehavior('lazy', next.behavior, generatedSignalRemoval);
    f.load();
    f.host.emit('plugins-changed', { id: 'old-owner', kind: 'removed' });
    expect(f.manager.ids()).toEqual(['lazy']);
    expect(f.manager.activeCount).toBe(2);
    expect(next.disposed).not.toHaveBeenCalled();
    newContext.releaseBehaviors();
    expect(next.disposed).toHaveBeenCalledTimes(2);
    expect(f.a.getObjectByName('Signals')).toBeUndefined();
    expect(f.b.getObjectByName('Signals')).toBeUndefined();
  });
});

it('releases registrations when an actual workspace transition disables the owner (P1)', () => {
  const f = pluginFixture(), behavior = adapter();
  const plugin: RVViewerPlugin = { id: 'owner', init(_viewer, context) {
    context!.registerBehavior!('lazy', behavior.behavior);
  } };
  f.pluginHost.use(plugin); f.load();
  const modes = new ModeManager({
    viewer: f.viewer as never,
    pluginsForMode: (_from, to) => ({ enable: [], activateHooks: [],
      disable: to === 'planner' ? [plugin] : [],
      deactivateHooks: to === 'planner' ? [plugin] : [] }),
    callPlugin,
    disablePlugin: id => f.pluginHost.disablePlugin(id),
    enablePlugin: id => f.pluginHost.enablePlugin(id),
    setContext() {}, emit() {},
  });
  modes.register({ id: 'hmi', label: 'HMI' }).register({ id: 'planner', label: 'Planner' });
  modes.setMode('hmi');
  expect(f.manager.activeCount).toBe(2);
  modes.setMode('planner');
  expect(f.viewer._disabledIds.has('owner')).toBe(true);
  expect(f.manager.count).toBe(0); expect(f.manager.activeCount).toBe(0);
  expect(behavior.disposed).toHaveBeenCalledTimes(2);
  expect(f.signalStore.stats().listeners).toBe(0);
  expect(f.statisticsManager.size).toBe(0);
});
