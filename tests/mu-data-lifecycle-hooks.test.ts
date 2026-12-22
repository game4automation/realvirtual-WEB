// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { InstancedMovingUnit, RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVSource } from '../src/core/engine/rv-source';
import { RVSink } from '../src/core/engine/rv-sink';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { classifyPreplacedMUs } from '../src/core/engine/rv-scene-loader';
import {
  installMuLifecycleHooks, uninstallMuLifecycleHooks, type MuLifecycleHooks,
} from '../src/core/engine/rv-mu-lifecycle-hooks';
import { muNode } from './_mu-preplaced-fixture';
import { sceneToGlb } from './helpers/migrate-769-fixtures';
import { loadBakedGLB } from './helpers/load-baked-glb';

const managers: RVTransportManager[] = [];
const bakeRegistries: BakeRegistry[] = [];
const resources: { dispose(): void }[] = [];
const spawned = vi.fn();
const consumed = vi.fn();
const reset = vi.fn();
const scope = new EventEmitter<ViewerEvents>();
const hooks: MuLifecycleHooks = {
  onLogicalSpawn: spawned, onLogicalConsume: consumed, onSimReset: reset,
};

beforeEach(() => {
  spawned.mockReset();
  consumed.mockReset();
  reset.mockReset();
  installMuLifecycleHooks(scope, hooks);
});
afterEach(() => {
  uninstallMuLifecycleHooks(scope, hooks);
  for (const tm of managers) tm.reset(true);
  for (const registry of bakeRegistries) registry.releaseAll();
  for (const resource of resources) resource.dispose();
  managers.length = resources.length = 0;
  bakeRegistries.length = 0;
});

function manager(scene = new Scene()): RVTransportManager {
  const tm = new RVTransportManager(scope);
  tm.scene = scene;
  tm.settleEnabled = false;
  tm.spawnVanishEffects = false;
  managers.push(tm);
  return tm;
}

function fixture(preferClone = false) {
  const scene = new Scene();
  const node = new Object3D();
  node.name = 'Source';
  node.userData.realvirtual = { Source: { Enabled: true } };
  const geometry = new BoxGeometry(.1, .1, .1);
  const material = new MeshBasicMaterial();
  resources.push(geometry, material);
  const template = new Mesh(geometry, material);
  template.name = 'Part';
  scene.add(node, template);
  const tm = manager(scene);
  const source = new RVSource(node);
  source.init({ registry: new NodeRegistry(), signalStore: new SignalStore(),
    scene, root: scene, transportManager: tm, events: scope, reapply: new SignalReapplyRegistry() });
  source.spawnParent = scene;
  source.setTemplate(template);
  source.AutomaticGeneration = false;
  source.reapplyConfig();
  tm.preferCloneMU = preferClone;
  return { scene, tm, source, template };
}

function spawnTick(rig: ReturnType<typeof fixture>): RVMovingUnit | InstancedMovingUnit {
  rig.source.GenerateMU = true;
  rig.tm.update(.02);
  rig.source.GenerateMU = false;
  const mu = rig.tm.mus[0];
  expect(mu).toBeTruthy();
  return mu;
}

describe('logical MU lifecycle integration', () => {
  for (const preferClone of [false, true]) {
    it(`continuous spawn reports the template once (clone=${preferClone})`, () => {
      const rig = fixture(preferClone);
      const mu = spawnTick(rig);
      expect(mu.isInstanced).toBe(!preferClone);
      expect(spawned).toHaveBeenCalledExactlyOnceWith(mu, rig.template);
      rig.tm.update(.02);
      expect(spawned).toHaveBeenCalledTimes(1);
      expect(consumed).not.toHaveBeenCalled();
    });
  }

  it('spawnMU delegates to spawn and emits once; rejected spawns emit nothing', () => {
    const { source, template } = fixture();
    const mu = source.spawnMU();
    expect(mu).toBeInstanceOf(RVMovingUnit);
    expect(spawned).toHaveBeenCalledExactlyOnceWith(mu, template);
    source.Enabled = false;
    expect(source.spawnMU()).toBeNull();
    expect(source.update(.02)).toBeNull();
    expect(spawned).toHaveBeenCalledTimes(1);
    source.despawnMU(mu);
    expect(consumed).toHaveBeenCalledExactlyOnceWith(mu);
  });

  it('initial baked load emits once per preplaced MU before activation', async () => {
    const authored = new Scene();
    authored.name = 'Cell';
    authored.add(muNode('Preplaced', [.1, .1, .1]));
    const floor = new Mesh(new BoxGeometry(2, .01, 2), new MeshBasicMaterial());
    resources.push(floor.geometry, floor.material);
    authored.add(floor);
    const bakeRegistry = new BakeRegistry();
    bakeRegistries.push(bakeRegistry);
    const result = await loadBakedGLB('lifecycle.glb', new Scene(), {
      data: await sceneToGlb(authored), loadKinematicsSidecar: false, bakeRegistry, events: scope,
    });
    if (result.bakedAsset) resources.push(result.bakedAsset);
    const tm = result.transportManager;
    managers.push(tm);
    expect(tm.preplacedMUs).toHaveLength(1);
    const mu = tm.preplacedMUs[0];
    expect(tm.preplacedActive).toBe(false);
    expect(spawned).toHaveBeenCalledExactlyOnceWith(mu, mu.node);
    tm.registerPreplaced(mu, result.root);
    classifyPreplacedMUs(result.root, tm);
    tm.activatePreplaced();
    tm.activatePreplaced();
    expect(spawned).toHaveBeenCalledTimes(1);
  });

  for (const removeFirst of [false, true]) {
    it(`removeMU and despawnMU overlap without duplicate consume (removeFirst=${removeFirst})`, () => {
      const rig = fixture();
      const mu = rig.tm.spawnFromSource(rig.source)!;
      expect(mu).toBeTruthy();
      if (!removeFirst) rig.source.despawnMU(mu);
      rig.tm.removeMU(mu, false);
      rig.source.despawnMU(mu);
      rig.source.despawnMU(null);
      rig.tm.removeMU(mu);
      expect(consumed).toHaveBeenCalledExactlyOnceWith(mu);
      expect(rig.tm.mus).toHaveLength(0);
      expect(rig.tm.totalConsumed).toBe(0);
    });
  }

  for (const preferClone of [false, true]) {
    it(`overlapping sinks and later despawn consume once (clone=${preferClone})`, () => {
      const rig = fixture(preferClone);
      const mu = spawnTick(rig);
      for (let i = 0; i < 2; i++) {
        const node = new Object3D();
        rig.scene.add(node);
        rig.tm.sinks.push(new RVSink(node, AABB.fromHalfSize(node, new Vector3(1, 1, 1))));
      }
      rig.tm.update(.02);
      rig.source.despawnMU(mu);
      expect(consumed).toHaveBeenCalledExactlyOnceWith(mu);
      expect(rig.tm.mus).toHaveLength(0);
      expect(rig.tm.totalConsumed).toBe(1);
    });

    it(`vanish without any sink consumes once (clone=${preferClone})`, () => {
      const rig = fixture(preferClone);
      const mu = spawnTick(rig);
      rig.tm.vanishMUsAtEndOfLine = true;
      mu.everOnSurface = true;
      mu.onLayoutObject = true;
      for (let i = 0; i < 150 && rig.tm.mus.length > 0; i++) rig.tm.update(.02);
      expect(rig.tm.sinks).toHaveLength(0);
      expect(rig.tm.mus).toHaveLength(0);
      rig.source.despawnMU(mu);
      expect(consumed).toHaveBeenCalledExactlyOnceWith(mu);
      expect(rig.tm.totalConsumed).toBe(1);
    });
  }

  it('DeleteAll consumes pending MUs that never entered the transport manager', () => {
    const rig = fixture();
    const mu = rig.source.spawnMU()!;
    rig.source.DeleteAll();
    rig.source.DeleteAll();
    expect(consumed).toHaveBeenCalledExactlyOnceWith(mu);
    rig.source.despawnMU(mu);
    expect(consumed).toHaveBeenCalledExactlyOnceWith(mu);
  });

  it('clone vanish completes its dissolve before consuming, without a sink', () => {
    const rig = fixture(true);
    const mu = spawnTick(rig);
    rig.tm.spawnVanishEffects = true;
    rig.tm.vanishMUsAtEndOfLine = true;
    mu.everOnSurface = true;
    mu.onLayoutObject = true;
    for (let i = 0; i < 105; i++) rig.tm.update(.02);
    expect(rig.tm.mus).toContain(mu);
    expect(consumed).not.toHaveBeenCalled();
    for (let i = 0; i < 50 && rig.tm.mus.length > 0; i++) rig.tm.update(.02);
    expect(rig.tm.mus).toHaveLength(0);
    expect(consumed).toHaveBeenCalledExactlyOnceWith(mu);
  });

  it('consuming a carrier also consumes its passive load exactly once', () => {
    const rig = fixture();
    const carrier = rig.tm.spawnFromSource(rig.source) as RVMovingUnit;
    const load = rig.source.spawnMU() as RVMovingUnit;
    carrier.loadedMus.push(load);
    load.loadedOn = carrier;
    carrier.node.add(load.node);
    rig.tm.removeMU(carrier);
    rig.source.despawnMU(load);
    expect(consumed.mock.calls.map(([mu]) => mu.id)).toEqual([carrier.id, load.id]);
  });

  it('restoring a preplaced carrier consumes its spawned loads, keeping the carrier alive', () => {
    const rig = fixture();
    const root = new Object3D();
    root.add(muNode('Carrier', [.5, .1, .5]));
    rig.scene.add(root);
    const [carrier] = classifyPreplacedMUs(root, rig.tm);
    const load = rig.source.spawnMU() as RVMovingUnit;
    carrier.loadedMus.push(load);
    load.loadedOn = carrier;
    carrier.node.add(load.node);
    rig.tm.restorePreplaced(false);
    rig.source.despawnMU(load);
    expect(consumed).toHaveBeenCalledExactlyOnceWith(load);
    expect(carrier.logicalLifecycleEnded).toBe(false);
  });

  it('promotion and its pool release emit nothing; the promoted logical MU consumes once', () => {
    const rig = fixture();
    const inst = spawnTick(rig) as InstancedMovingUnit;
    expect(inst).toBeInstanceOf(InstancedMovingUnit);
    const clone = rig.tm.promoteInstancedMU(inst)!;
    expect(clone).toBeInstanceOf(RVMovingUnit);
    expect(clone.id).toBe(inst.id);
    expect(spawned).toHaveBeenCalledTimes(1);
    expect(consumed).not.toHaveBeenCalled();
    rig.source.despawnMU(inst); // stale reference to the retired visual
    expect(consumed).not.toHaveBeenCalled();
    rig.tm.removeMU(clone);
    rig.source.despawnMU(inst);
    rig.source.despawnMU(clone);
    expect(consumed).toHaveBeenCalledExactlyOnceWith(clone);
  });

  it('releasing a pool slot directly does not emit logical events', () => {
    const rig = fixture();
    const inst = spawnTick(rig) as InstancedMovingUnit;
    spawned.mockClear();
    rig.source.pool!.release(inst);
    expect(spawned).not.toHaveBeenCalled();
    expect(consumed).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });

  it('reset emits once before restored preplaced spawns, and re-arms their consume latch', () => {
    const scene = new Scene();
    const root = new Object3D();
    root.add(muNode('Preplaced', [.1, .1, .1]));
    scene.add(root);
    const tm = manager(scene);
    const [mu] = classifyPreplacedMUs(root, tm);
    tm.activatePreplaced();
    tm.removeMU(mu);
    expect(consumed).toHaveBeenCalledTimes(1);
    spawned.mockClear();
    const order: string[] = [];
    reset.mockImplementation(() => order.push('reset'));
    spawned.mockImplementation(() => order.push('spawn'));
    tm.reset();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['reset', 'spawn']);
    expect(spawned).toHaveBeenCalledExactlyOnceWith(mu, mu.node);
    tm.activatePreplaced();
    tm.removeMU(mu);
    expect(consumed).toHaveBeenCalledTimes(2);
    tm.reset(true);
    expect(reset).toHaveBeenCalledTimes(2);
    expect(spawned).toHaveBeenCalledTimes(1);
  });

  it('preserves normal spawning, removal and reset with no installed hook', () => {
    uninstallMuLifecycleHooks(scope, hooks);
    const rig = fixture();
    const mu = spawnTick(rig);
    rig.tm.removeMU(mu);
    rig.tm.reset();
    expect(rig.tm.mus).toHaveLength(0);
    expect(rig.source.Created).toBe(0);
    expect(spawned).not.toHaveBeenCalled();
    expect(consumed).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });

  it('reset retires spawned visuals without a later stale-reference consume', () => {
    const rig = fixture();
    const mu = rig.tm.spawnFromSource(rig.source)!;
    rig.tm.reset();
    rig.source.despawnMU(mu);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(consumed).not.toHaveBeenCalled();
  });
});
