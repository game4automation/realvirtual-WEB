// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { RVSource } from '../src/core/engine/rv-source';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVSink } from '../src/core/engine/rv-sink';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { AABB } from '../src/core/engine/rv-aabb';
import { installMuLifecycleHooks, uninstallMuLifecycleHooks } from '../src/core/engine/rv-mu-lifecycle-hooks';
import { MUDataStore, createMUDataHooks } from '../src/core/engine/rv-mu-data';
import { inventoryMUs, isTestScopeMU, markTestScopeMU, rollbackTestScopeMUs } from '../src/core/engine/rv-test-scope-mu';
import { detachMU, holdMU } from '../src/core/engine/rv-mu-hold';
import { loadMu, unloadMu } from '../src/core/engine/rv-mu-load';
import { ConnectionHoldController, __setConnectionHoldsForTests } from '../src/core/engine/rv-connection-hold';
import { createLocalFlowBackend, trackFlowLedger } from '../src/core/sdk/rv-sdk-flow';
import { testScopeOf } from '../src/core/testing/rv-test-scope';
import type { TestScopeEndResult } from '../src/core/testing/rv-test-scope';
import { ensureTestScopeCommandsRegistered } from '../src/core/testing/test-scope-command-descriptors';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMuCommandsRegistered } from '../src/plugins/mu-interaction-plugin';
import type { RVViewer } from '../src/core/rv-viewer';
import { queryValue } from './helpers/query-value';
import { abortVariants, proveBounded, MU_PROOFS } from './helpers/bounded-command-proof';

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  __setConnectionHoldsForTests(null);
  commandRegistry.attachViewer(undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// Real engine components, configured directly as in the MU manipulation fixtures.
function line() {
  const scene = new Scene();
  const root = new Object3D();
  root.name = 'Line';
  scene.add(root);
  const registry = new NodeRegistry();
  const tm = new RVTransportManager();
  tm.scene = scene;
  const listeners = new Map<string, Set<() => void>>();
  const viewer = { scene, registry, transportManager: tm,
    simulationKernel: { mode: 'continuous' }, modes: { activeMode: 'commissioning' },
    on: (event: string, cb: () => void) => {
      const callbacks = listeners.get(event) ?? new Set<() => void>();
      listeners.set(event, callbacks);
      callbacks.add(cb);
      return () => callbacks.delete(cb);
    },
  } as unknown as RVViewer;
  const node = (name: string, x = 0) => {
    const result = new Object3D(); result.name = name; result.position.x = x;
    root.add(result); registry.registerNode(`Line/${name}`, result);
    return result;
  };
  const geometry = new BoxGeometry(0.1, 0.1, 0.1);
  const material = new MeshBasicMaterial();
  const template = new Mesh(geometry, material);
  template.name = 'Part';
  const source = new RVSource(node('Source', 10));
  source.spawnParent = scene;
  source.setTemplate(template);
  source.useInstancing = false;
  tm.sources.push(source);
  const sensorNode = node('Sensor');
  const sensor = new RVSensor(sensorNode, AABB.fromHalfSize(sensorNode, new Vector3(0.2, 0.2, 0.2)));
  sensor.UseRaycast = false;
  tm.sensors.push(sensor);
  const sinkNode = node('Sink', 5);
  const sink = new RVSink(sinkNode, AABB.fromHalfSize(sinkNode, new Vector3(0.2, 0.2, 0.2)));
  tm.sinks.push(sink);
  const scope = testScopeOf(viewer);
  disposers.push(() => { scope.abortSync('pagehide'); tm.reset(true); geometry.dispose(); material.dispose(); });
  ensureMuCommandsRegistered();
  const execute = (args: Record<string, unknown> = {}) => commandRegistry.execute('mu.spawn', {
    source: 'Line/Source', at: { sensor: 'Line/Sensor' }, ...args,
  }, { origin: 'mcp', viewer });
  const spawn = async (token?: string, at?: Record<string, unknown>) => {
    const result = await execute({ ...(token ? { scope: token } : {}), ...(at ? { at } : {}) });
    expect(result.ok).toBe(true);
    const mu = tm.mus[tm.mus.length - 1] as RVMovingUnit;
    tm.refreshDetection();
    return mu;
  };
  return { scene, root, tm, viewer, source, sensor, sink, scope, spawn, execute, listeners };
}

function expectPosition(actual: number[], expected: number[]) {
  expected.forEach((value, index) => expect(actual[index]).toBeCloseTo(value, 7));
}

function snapshotMUs(h: ReturnType<typeof line>, mus: RVMovingUnit[]) {
  const states = mus.map(mu => ({ mu, parent: mu.node.parent, loadedOn: mu.loadedOn,
    loads: [...mu.loadedMus], heldBy: mu.heldBy, active: h.tm.hasMU(mu),
    pose: [...mu.node.position.toArray(), ...mu.node.quaternion.toArray(), ...mu.node.scale.toArray()] }));
  return () => { for (const state of states) {
    const { mu } = state;
    expect(mu.node.parent).toBe(state.parent);
    expect(mu.loadedOn).toBe(state.loadedOn);
    expect(mu.loadedMus).toEqual(state.loads);
    expect(mu.heldBy).toBe(state.heldBy);
    expect(h.tm.hasMU(mu)).toBe(state.active);
    expect(inventoryMUs(h.tm).has(mu)).toBe(true);
    expect([...mu.node.position.toArray(), ...mu.node.quaternion.toArray(), ...mu.node.scale.toArray()]).toEqual(state.pose);
  } };
}

describe('MU test commands with real engine components', () => {
  it.each(abortVariants(MU_PROOFS))('$id settles (aborted before dispatch: $before)', async ({ id, before }) => {
    vi.useFakeTimers();
    const h = line();
    const token = h.scope.begin('bounded MU');
    try {
      // list traverses a non-empty inventory; spawn uses the real Source/template.
      if (id === 'mu.list') await h.spawn(token);
      await proveBounded(commandRegistry, h.viewer, id, id === 'mu.list' ? {} : {
        source: 'Line/Source', at: { sensor: 'Line/Sensor' }, scope: token,
      }, before);
      if (!before && id === 'mu.spawn') expect(h.tm.mus).toHaveLength(1);
    } finally { await h.scope.end(token); }
  });

  function expectForeignAlive(h: ReturnType<typeof line>, foreign: RVMovingUnit) {
    expect(inventoryMUs(h.tm).has(foreign)).toBe(true);
    let root: Object3D = foreign.node;
    while (root.parent) root = root.parent;
    expect(root).toBe(h.scene);
    expect(isTestScopeMU(foreign)).toBe(false);
  }

  it('distinguishes a newly passive spawn from an old passive MU unloaded by a throwing hook', async () => {
    const h = line();
    const carrier = await h.spawn();
    const foreign = await h.spawn();
    expect(loadMu(foreign, carrier, h.tm)).toBe(true);
    h.tm.muLifecycleHook = {
      onMUSpawned: mu => {
        if (mu.isInstanced) throw new Error('expected clone');
        expect(loadMu(mu, carrier, h.tm)).toBe(true);
        unloadMu(foreign, h.tm);
        detachMU(foreign, 'user', h.scene);
        throw new Error('hook after load exchange');
      }, onMURemoved: () => {},
    };
    const result = await h.execute();
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain('may have remained');
    expectForeignAlive(h, foreign);
    expectForeignAlive(h, carrier);
    h.tm.muLifecycleHook = null;
  });

  it('retains an owned MU containing a foreign hold outside the load tree', async () => {
    const h = line();
    const holds = new ConnectionHoldController();
    __setConnectionHoldsForTests(holds);
    const flow = createLocalFlowBackend();
    disposers.push(trackFlowLedger(flow));
    const foreign = await h.spawn();
    const token = h.scope.begin('foreign hold');
    const own = await h.spawn(token);
    expect(holds.hold(own.id, h.tm)).toBe('held');
    flow.park(flow.accept({ id: own.id, type: '' }).id);
    holdMU(foreign, own.node, 'grip', { loadHost: h.tm });
    expect(own.loadedMus).toEqual([]);
    const result = await h.scope.end(token);
    expect(result.leftovers).toHaveLength(1);
    expect(result.leftovers[0].reason).toBe(`revert failed: leftover: MU ${own.id}: holds foreign MU ${foreign.id}`);
    expect(h.tm.hasMU(own)).toBe(true);
    expect(holds.heldCount).toBe(1);
    expect(flow.held.map(mu => mu.id)).toContain(own.id);
    expect(flow.isParked(own.id)).toBe(true);
    expectForeignAlive(h, foreign);
  });

  it('MU4: a test MU carrying a foreign MU stays untouched and is reported as leftover', async () => {
    const h = line();
    ensureTestScopeCommandsRegistered();
    const opts = { origin: 'mcp' as const, viewer: h.viewer };
    const begun = await commandRegistry.execute('test.scope.begin', { name: 'MU4' }, opts);
    expect(begun.ok).toBe(true);
    const { token } = (begun as { ok: true; value: { token: string } }).value;
    // Both spawns use the real Source through the registry; only the carrier is scoped.
    const own = await h.spawn(token);
    const foreign = await h.spawn();
    expect(isTestScopeMU(own)).toBe(true);
    expect(isTestScopeMU(foreign)).toBe(false);
    expect(loadMu(foreign, own, h.tm)).toBe(true);
    const holds = new ConnectionHoldController();
    __setConnectionHoldsForTests(holds);
    expect(holds.hold(own.id, h.tm)).toBe('held');
    const flow = createLocalFlowBackend();
    disposers.push(trackFlowLedger(flow));
    for (const mu of [own, foreign]) flow.park(flow.accept({ id: mu.id, type: '' }).id);
    const unchanged = snapshotMUs(h, [own, foreign]);
    const release = vi.spyOn(holds, 'releaseForRemoval');
    const forget = vi.spyOn(flow, 'forget');

    const ended = await commandRegistry.execute('test.scope.end', { token }, opts);
    expect(ended.ok).toBe(true);
    const result = (ended as { ok: true; value: TestScopeEndResult }).value;
    expect(result.leftovers).toHaveLength(1);
    expect(result.leftovers[0].description).toBe(`Spawned MU ${own.id}`);
    expect(result.leftovers[0].reason).toContain(`carries foreign MU ${foreign.id}`);
    expect(result.reverted).not.toContain(`Spawned MU ${own.id}`);
    unchanged();
    expect(h.tm.hasMU(own)).toBe(true);
    expect(isTestScopeMU(own)).toBe(true);
    expect(isTestScopeMU(foreign)).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(holds.heldCount).toBe(1);
    expect(flow.held.map(mu => mu.id)).toEqual([own.id, foreign.id]);
    for (const mu of [own, foreign]) expect(flow.isParked(mu.id)).toBe(true);
    expect(h.scope.lastEnd?.leftovers).toEqual(result.leftovers);
  });

  it('checks foreign descendants before unloading any load or releasing bookings', async () => {
    const h = line();
    const holds = new ConnectionHoldController();
    __setConnectionHoldsForTests(holds);
    const flow = createLocalFlowBackend();
    disposers.push(trackFlowLedger(flow));
    const first = await h.spawn();
    const held = await h.spawn();
    const token = h.scope.begin('held foreign load');
    const own = await h.spawn(token);
    expect(loadMu(first, own, h.tm)).toBe(true);
    holdMU(held, own.node, 'grip', { loadHost: h.tm });
    expect(holds.hold(own.id, h.tm)).toBe('held');
    flow.park(flow.accept({ id: own.id, type: '' }).id);
    const loads = [...own.loadedMus];
    const parent = own.node.parent;
    const result = await h.scope.end(token);
    expect(result.leftovers).toHaveLength(1);
    expect(JSON.stringify(result.leftovers)).toMatch(/(?:carries|holds) foreign MU/);
    expect(JSON.stringify(result.leftovers)).not.toContain('already released');
    expect(h.tm.hasMU(own)).toBe(true);
    expect(own.node.parent).toBe(parent);
    expect(own.loadedMus).toEqual(loads);
    expect(first.loadedOn).toBe(own);
    expect(first.node.parent).toBe(own.node);
    expect(holds.heldCount).toBe(1);
    expect(flow.held.map(mu => mu.id)).toContain(own.id);
    expect(flow.isParked(own.id)).toBe(true);
    expectForeignAlive(h, first);
    expectForeignAlive(h, held);
  });

  it('leaves foreign loads untouched without invoking activation callbacks', async () => {
    const h = line();
    const foreign = await h.spawn();
    const token = h.scope.begin('no unload callback');
    const own = await h.spawn(token);
    expect(loadMu(foreign, own, h.tm)).toBe(true);
    const activate = vi.spyOn(h.tm, 'activateMU');
    expect(JSON.stringify((await h.scope.end(token)).leftovers)).toContain(`carries foreign MU ${foreign.id}`);
    expect(activate).not.toHaveBeenCalled();
    expect(foreign.loadedOn).toBe(own);
    expect(foreign.node.parent).toBe(own.node);
  });

  it('preserves a foreign MU after an unload callback fails before reparenting', async () => {
    const h = line();
    const foreign = await h.spawn();
    const token = h.scope.begin('incomplete unload');
    const own = await h.spawn(token);
    expect(loadMu(foreign, own, h.tm)).toBe(true);
    // Real unload, with a host callback that activates successfully then fails.
    expect(() => unloadMu(foreign, {
      deactivateMU: mu => h.tm.deactivateMU(mu),
      activateMU: mu => { h.tm.activateMU(mu); throw new Error('release interrupted'); },
    })).toThrow('release interrupted');
    expect(foreign.loadedOn).toBeNull();
    expect(own.loadedMus).toEqual([]);
    const result = await h.scope.end(token);
    expect(result.leftovers).toHaveLength(1);
    expect(JSON.stringify(result.leftovers)).toContain(`foreign MU ${foreign.id}`);
    expectForeignAlive(h, foreign);
  });

  it('occupies a sensor and releases occupancy, holds and flow bookings on rollback', async () => {
    const h = line();
    const holds = new ConnectionHoldController();
    __setConnectionHoldsForTests(holds);
    const flow = createLocalFlowBackend();
    disposers.push(trackFlowLedger(flow));
    const token = h.scope.begin('sensor');
    const mu = await h.spawn(token);
    expect(h.sensor.occupied).toBe(true);
    expect(h.sensor.occupiedMU).toBe(mu);
    expect(holds.hold(mu.id, h.tm)).toBe('held');
    flow.park(flow.accept({ id: mu.id, type: '' }).id);
    expect(flow.isParked(mu.id)).toBe(true);
    const result = await h.scope.end(token);
    expect(result.leftovers).toEqual([]);
    expect(h.sensor.occupied).toBe(false);
    expect(h.sensor.occupiedMU).toBeNull();
    expect(holds.heldCount).toBe(0);
    expect(flow.held).toEqual([]);
    expect(flow.isParked(mu.id)).toBe(false);
    expect(mu.node.parent).toBeNull();
    expect(h.tm.mus).toEqual([]);
  });

  it('leaves paused physics occupation until the provider next updates it', async () => {
    const h = line();
    const token = h.scope.begin('physics sensor');
    const mu = await h.spawn(token);
    h.tm.physicsManagedSensors = new Set([h.sensor]);
    h.sensor.applyPhysicsResult(mu);
    const changed = vi.fn();
    h.sensor.onChanged = changed;
    expect((await h.scope.end(token)).leftovers).toEqual([]);
    expect(h.sensor.occupied).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    h.sensor.applyPhysicsResult(null);
    expect(h.sensor.occupied).toBe(false);
    expect(changed).toHaveBeenCalledWith(false, h.sensor);
  });

  it('keeps a sensor occupied without a free edge when one of two normal MUs is removed', async () => {
    const h = line();
    const first = await h.spawn();
    const second = await h.spawn();
    expect(h.sensor.occupied).toBe(true);
    const changed = vi.fn();
    h.sensor.onChanged = changed;
    h.tm.removeMU(first);
    h.tm.refreshDetection();
    expect(h.sensor.occupied).toBe(true);
    expect(h.sensor.occupiedMU).toBe(second);
    expect(changed.mock.calls.some(([occupied]) => occupied === false)).toBe(false);
  });

  it.each([{ Missing: 1 }, { Count: 'invalid' }])('invalid data does not reach a real Source or lifecycle hook: %j', async data => {
    const h = line();
    h.source.muTemplate!.userData.realvirtual = { MUData: { Fields: [
      { Name: 'Count', Type: 'Int', ShowOnLabel: false },
    ] } };
    Object.assign(h.viewer, { getPlugin: () => undefined });
    const hook = vi.fn();
    h.tm.muLifecycleHook = { onMUSpawned: hook, onMURemoved: vi.fn() };
    const before = h.source.Created;
    expect(await h.execute({ data })).toMatchObject({ ok: false });
    expect(h.source.Created).toBe(before);
    expect(h.tm.totalSpawned).toBe(0);
    expect(h.tm.mus).toEqual([]);
    expect(hook).not.toHaveBeenCalled();
  });

  it('counts a real sink-consumed MU as reverted without leftovers', async () => {
    const h = line();
    const token = h.scope.begin('sink');
    const consumed = vi.fn();
    h.sink.onConsumed = consumed;
    const mu = await h.spawn(token, { path: 'Line/Sink' });
    h.tm.spawnEnabled = false;
    h.tm.update(1 / 60);
    expect(consumed).toHaveBeenCalledWith(mu, h.sink);
    expect(h.tm.totalConsumed).toBe(1);
    expect(h.tm.hasMU(mu)).toBe(false);
    expect(await h.scope.end(token)).toMatchObject({
      reverted: [`Spawned MU ${mu.id}`], leftovers: [],
    });
    expect(h.tm.mus).toEqual([]);
  });

  it('removes a passive test load while preserving its foreign carrier', async () => {
    const h = line();
    const carrier = await h.spawn();
    const token = h.scope.begin('passive');
    const own = await h.spawn(token, { position: [0, 100, 0] });
    expect(loadMu(own, carrier, h.tm)).toBe(true);
    expect(h.tm.hasMU(own)).toBe(false);
    const carrierParent = carrier.node.parent;
    const carrierPose = carrier.node.matrix.clone();
    const carrierHolder = carrier.heldBy;
    const dispose = vi.fn();
    const off = h.tm.addPhysicsMUHook({ onMUDisposed: dispose });
    disposers.push(off);
    await h.scope.end(token);
    expect(own.node.parent).toBeNull();
    expect(own.loadedOn).toBeNull();
    expect(carrier.loadedMus).toEqual([]);
    expect(h.tm.hasMU(carrier)).toBe(true);
    expect(carrier.node.parent).toBe(carrierParent);
    expect(carrier.node.matrix.equals(carrierPose)).toBe(true);
    expect(carrier.heldBy).toBe(carrierHolder);
    expect(dispose).toHaveBeenCalledWith(own);
  });

  it.each([false, true])('preserves mixed load trees unchanged (passive carrier: %s)', async passive => {
    const h = line();
    const outer = passive ? await h.spawn() : null;
    const token = h.scope.begin('mixed tree');
    const own = await h.spawn(token);
    const foreign = await h.spawn();
    const descendant = await h.spawn(token);
    expect(loadMu(descendant, foreign, h.tm)).toBe(true);
    expect(loadMu(foreign, own, h.tm)).toBe(true);
    if (outer) expect(loadMu(own, outer, h.tm)).toBe(true);
    const unchanged = snapshotMUs(h, [own, foreign, descendant, ...(outer ? [outer] : [])]);
    const result = await h.scope.end(token);
    expect(JSON.stringify(result.leftovers)).toContain(`carries foreign MU ${foreign.id}`);
    unchanged();
  });

  it('cleans up a throwing spawn hook without removing a foreign MU or restoring counters', async () => {
    const h = line();
    const foreign = await h.spawn();
    h.source.LimitNumber = true; h.source.MaxNumberMUs = 2;
    const before = h.source.Created;
    const spawned = h.tm.totalSpawned;
    h.tm.muLifecycleHook = { onMUSpawned: () => { throw new Error('hook failed'); }, onMURemoved: vi.fn() };
    const result = await h.execute();
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain('Spawn failed: hook failed');
    expect(JSON.stringify(result)).toContain('Source.Created, quantity usage, MU numbering');
    expect(JSON.stringify(result)).toContain('cannot be rolled back');
    expect(h.tm.mus).toEqual([foreign]);
    expect(foreign.node.parent).not.toBeNull();
    expect(h.source.Created).toBe(before + 1);
    expect(h.tm.totalSpawned).toBe(spawned + 1);
    expect(h.source.canSpawn()).toBe(false);
    h.tm.muLifecycleHook = null;
  });

  it('preserves a foreign load attached by a hook when the next preparation step fails', async () => {
    const h = line();
    const foreign = await h.spawn();
    h.tm.spawnVanishEffects = false;
    let own!: RVMovingUnit;
    h.tm.muLifecycleHook = {
      onMUSpawned: mu => {
        if (mu.isInstanced) throw new Error('expected clone');
        own = mu;
        expect(loadMu(foreign, mu, h.tm)).toBe(true);
        vi.spyOn(mu, 'updateAABB').mockImplementationOnce(() => { throw new Error('placement failed'); });
      }, onMURemoved: vi.fn(),
    };
    const result = await h.execute();
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain('Spawn failed: placement failed');
    expect(JSON.stringify(result)).toContain('cannot be rolled back');
    expect(JSON.stringify(result)).toContain(`carries foreign MU ${foreign.id}`);
    expect(h.tm.mus).toEqual([own]);
    expect(foreign.loadedOn).toBe(own);
    expect(own.loadedMus).toEqual([foreign]);
    expect(foreign.node.parent).toBe(own.node);
    h.tm.muLifecycleHook = null;
  });

  it('preserves multilevel foreign loads and every hold and ledger booking', async () => {
    const h = line();
    const own = await h.spawn(), a = await h.spawn(), b = await h.spawn();
    markTestScopeMU(own, 'tree');
    expect(loadMu(b, a, h.tm)).toBe(true);
    expect(loadMu(a, own, h.tm)).toBe(true);
    const holds = new ConnectionHoldController();
    __setConnectionHoldsForTests(holds);
    expect(holds.hold(own.id, h.tm)).toBe('held');
    const flow = createLocalFlowBackend();
    disposers.push(trackFlowLedger(flow));
    for (const mu of [own, a, b]) flow.park(flow.accept({ id: mu.id, type: '' }).id);
    const unchanged = snapshotMUs(h, [own, a, b]);
    const release = vi.spyOn(holds, 'releaseForRemoval');
    const forget = vi.spyOn(flow, 'forget');
    expect(() => rollbackTestScopeMUs(h.tm, 'tree')).toThrow(`carries foreign MU ${a.id}`);
    unchanged();
    expect(release).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(holds.heldCount).toBe(1);
    expect(flow.held.map(mu => mu.id)).toEqual([own.id, a.id, b.id]);
    for (const mu of [own, a, b]) expect(flow.isParked(mu.id)).toBe(true);
  });

  it('keeps own siblings on a carrier that stays and names every leftover', async () => {
    const h = line();
    const carrier = await h.spawn(), x = await h.spawn(), z = await h.spawn(), y = await h.spawn();
    for (const mu of [carrier, x, z]) markTestScopeMU(mu, 'mixed');
    expect(loadMu(y, x, h.tm)).toBe(true);
    expect(loadMu(x, carrier, h.tm)).toBe(true);
    expect(loadMu(z, carrier, h.tm)).toBe(true);
    const unchanged = snapshotMUs(h, [carrier, x, z, y]);
    let message = '';
    try { rollbackTestScopeMUs(h.tm, 'mixed'); } catch (error) { message = String(error); }
    expect(message).toContain(`MU ${carrier.id}: carries foreign MU ${y.id}`);
    expect(message).toContain(`MU ${x.id}: carries foreign MU ${y.id}`);
    expect(message).toContain(`MU ${z.id}: on a carrier that stays`);
    unchanged();
  });

  it('removes a purely own passive tree deepest first', async () => {
    const h = line();
    const mus = [await h.spawn(), await h.spawn(), await h.spawn()];
    mus.forEach(mu => markTestScopeMU(mu, 'pure'));
    expect(loadMu(mus[2], mus[1], h.tm)).toBe(true);
    expect(loadMu(mus[1], mus[0], h.tm)).toBe(true);
    const removed: number[] = [];
    h.tm.muLifecycleHook = { onMUSpawned: vi.fn(), onMURemoved: mu => { removed.push(mu.id); } };
    rollbackTestScopeMUs(h.tm, 'pure');
    expect(removed).toEqual(mus.map(mu => mu.id).reverse());
    expect(h.tm.mus).toEqual([]);
    for (const mu of mus) expect(mu.node.parent).toBeNull();
    h.tm.muLifecycleHook = null;
  });

  it('checks again when an earlier removal hook loads a foreign MU on the next MU', async () => {
    const h = line();
    const first = await h.spawn(), next = await h.spawn(), foreign = await h.spawn();
    markTestScopeMU(first, 'callback'); markTestScopeMU(next, 'callback');
    let unchanged: (() => void) | undefined;
    h.tm.muLifecycleHook = { onMUSpawned: vi.fn(), onMURemoved: mu => {
      if (mu === first) {
        expect(loadMu(foreign, next, h.tm)).toBe(true);
        unchanged = snapshotMUs(h, [next, foreign]);
      }
    } };
    expect(() => rollbackTestScopeMUs(h.tm, 'callback')).toThrow(`carries foreign MU ${foreign.id}`);
    expect(unchanged).toBeDefined();
    unchanged!();
    expect(first.node.parent).toBeNull();
    h.tm.muLifecycleHook = null;
  });

  it.each(['hold', 'ledger'])('reports precisely the partial state after throwing %s cleanup', async step => {
    const h = line();
    const own = await h.spawn(); markTestScopeMU(own, 'partial');
    const holds = new ConnectionHoldController(); __setConnectionHoldsForTests(holds);
    expect(holds.hold(own.id, h.tm)).toBe('held');
    const flow = createLocalFlowBackend(); disposers.push(trackFlowLedger(flow));
    flow.park(flow.accept({ id: own.id, type: '' }).id);
    if (step === 'hold') {
      vi.spyOn(holds, 'releaseForRemoval').mockImplementationOnce(() => { throw new Error('hold failed'); });
    } else {
      disposers.push(trackFlowLedger({ forget: () => { throw new Error('ledger failed'); } }));
    }
    let message = '';
    try { rollbackTestScopeMUs(h.tm, 'partial'); } catch (error) { message = String(error); }
    if (step === 'hold') {
      expect(message).toContain('holds partially released');
      expect(message).not.toContain('flow bookings');
      expect(flow.isParked(own.id)).toBe(true);
    } else {
      expect(message).toContain('holds released; flow bookings partially released');
      expect(holds.heldCount).toBe(0);
      expect(flow.held).toEqual([]);
    }
    expect(h.tm.hasMU(own)).toBe(true);
    expect(own.node.parent).not.toBeNull();
  });

  it('uses one inventory traversal and one detection refresh for 300 owned MUs', async () => {
    const h = line();
    for (let i = 0; i < 300; i++) markTestScopeMU(await h.spawn(), 'cost');
    // inventoryMUs starts its one full traversal with active-array forEach.
    const inventory = vi.spyOn(h.tm.mus, 'forEach');
    const refresh = vi.spyOn(h.tm, 'refreshDetection');
    rollbackTestScopeMUs(h.tm, 'cost');
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(h.tm.mus).toHaveLength(0);
  });

  it('continues bulk rollback after a removal hook throws and names the one leftover', async () => {
    const h = line();
    const mus = [await h.spawn(), await h.spawn(), await h.spawn()];
    for (const mu of mus) markTestScopeMU(mu, 'bulk');
    const cause = new Error('removal failed');
    h.tm.muLifecycleHook = { onMUSpawned: vi.fn(), onMURemoved: mu => {
      if (mu === mus[1]) throw cause;
    } };
    let failure: unknown;
    try { rollbackTestScopeMUs(h.tm, 'bulk'); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: `leftover: MU ${mus[1].id}: removal failed; holds released; flow bookings released`, cause });
    expect(h.tm.mus).toEqual([mus[1]]);
    expect(mus[0].node.parent).toBeNull();
    expect(mus[2].node.parent).toBeNull();
    h.tm.muLifecycleHook = null;
  });

  it('reports one scope leftover while removing the other two booked MUs', async () => {
    const h = line();
    const token = h.scope.begin('throwing removal');
    const first = await h.spawn(token);
    const stuck = await h.spawn(token);
    const last = await h.spawn(token);
    h.tm.muLifecycleHook = { onMUSpawned: vi.fn(), onMURemoved: mu => {
      if (mu === stuck) throw new Error('removal failed');
    } };
    const result = await h.scope.end(token);
    expect(result.leftovers).toEqual([{
      description: `Spawned MU ${stuck.id}`,
      reason: `revert failed: leftover: MU ${stuck.id}: removal failed; holds released; flow bookings released`,
    }]);
    expect(result.reverted).toEqual([`Spawned MU ${last.id}`, `Spawned MU ${first.id}`]);
    expect(h.tm.mus).toEqual([stuck]);
    expect(first.node.parent).toBeNull();
    expect(last.node.parent).toBeNull();
    h.tm.muLifecycleHook = null;
  });

  it('allows a sensor callback to remove another MU during rollback without leaving a corpse', async () => {
    const h = line();
    const other = await h.spawn(undefined, { position: [2000, 0, 0] });
    const token = h.scope.begin('reentrant');
    const own = await h.spawn(token);
    const changed = vi.fn(occupied => { if (!occupied) h.tm.removeMU(other); });
    h.sensor.onChanged = changed;
    expect((await h.scope.end(token)).leftovers).toEqual([]);
    expect(changed).toHaveBeenCalledWith(false, h.sensor);
    expect(h.tm.mus).toEqual([]);
    expect(h.tm.hasMU(own)).toBe(false);
    expect(h.tm.hasMU(other)).toBe(false);
    expect(own.node.parent).toBeNull();
    expect(other.node.parent).toBeNull();
  });

  it('exposes Source pose and template data to lifecycle observers, then prepared data at first target detection', async () => {
    const h = line();
    const config = { Fields: [{ Name: 'Count', Type: 'Int' as const, Default: 3, ShowOnLabel: false }] };
    h.source.muTemplate!.userData.realvirtual = { MUData: config };
    const store = new MUDataStore();
    (h.source as unknown as { transportManager: RVTransportManager }).transportManager = h.tm;
    const hooks = createMUDataHooks(store, node => node === h.source.muTemplate ? config : null);
    installMuLifecycleHooks(h.tm.muLifecycleScope, hooks);
    disposers.push(() => uninstallMuLifecycleHooks(h.tm.muLifecycleScope, hooks));
    Object.assign(h.viewer, { getPlugin: () => ({ handle: { active: true, store } }) });
    const observations: { position: number[]; count: unknown }[] = [];
    h.tm.muLifecycleHook = { onMUSpawned: mu => {
      observations.push({ position: mu.getWorldPosition(new Vector3()).toArray(), count: store.get(mu.id, 'Count') });
    }, onMURemoved: vi.fn() };
    const detections: unknown[] = [];
    h.sensor.onChanged = occupied => {
      if (occupied) detections.push(store.get(h.sensor.occupiedMU!.id, 'Count'));
    };
    const result = await h.execute({ data: { Count: 7 } });
    expect(result).toMatchObject({ ok: true, value: { limits: expect.any(Array) } });
    expect(observations).toEqual([{ position: h.source.node.getWorldPosition(new Vector3()).toArray(), count: 3 }]);
    h.tm.refreshDetection();
    expect(detections).toEqual([7]);
    expectPosition(h.sensor.occupiedMU!.getWorldPosition(new Vector3()).toArray(), [0, 0, 0]);
    h.tm.muLifecycleHook = null;
  });

  it('ends source grow clipping so the relocated MU is visible at the target', async () => {
    const h = line();
    // Supply a deterministic discharge direction; spawning and Grow remain real.
    vi.spyOn(h.source, 'getDischargeDirection').mockImplementation(out => out.set(1, 0, 0));
    const atSource = h.tm.spawnFromSource(h.source) as RVMovingUnit;
    expect(atSource.grow).not.toBeNull();
    h.tm.removeMU(atSource);
    const mu = await h.spawn();
    expect(mu.grow).toBeNull();
    expect(mu.node.visible).toBe(true);
    mu.node.traverse(node => {
      if (node instanceof Mesh) {
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        for (const material of materials) expect(material.clippingPlanes ?? []).toHaveLength(0);
      }
    });
    expectPosition(mu.node.getWorldPosition(new Vector3()).toArray(), [0, 0, 0]);
  });

  it('round trips Unity millimetres under rotated and scaled parents', async () => {
    const h = line();
    h.root.position.set(2, 3, 4); h.root.rotation.y = Math.PI / 2; h.root.scale.set(2, 3, 4);
    // Destination deliberately exercises a transformed actual MU parent.
    h.source.destination = h.root;
    const mu = await h.spawn(undefined, { position: [1200, 2300, -3400] });
    expect(mu.node.parent).toBe(h.root);
    expectPosition(mu.node.getWorldPosition(new Vector3()).toArray(), [-1.2, 2.3, -3.4]);
    const listed = JSON.parse(await queryValue(h.viewer, 'mu.list'));
    expectPosition(listed.mus[0].position, [1200, 2300, -3400]);
    const target = h.sensor.node.getWorldPosition(new Vector3());
    const atSensor = await h.spawn();
    expectPosition(atSensor.node.getWorldPosition(new Vector3()).toArray(), target.toArray());
  });

  it('aborts the scope and rolls back on model-cleared', async () => {
    const h = line();
    const active = h.scope.begin('model-change');
    const mu = await h.spawn(active);
    for (const listener of [...h.listeners.get('model-cleared')!]) listener();
    // One synchronous revert is awaited by finish(), followed by the abort promise.
    await Promise.resolve();
    await Promise.resolve();
    expect(h.scope.isOpen).toBe(false);
    expect(h.scope.lastEnd).toMatchObject({ reason: 'model-cleared', leftovers: [] });
    expect(h.tm.hasMU(mu)).toBe(false);
    expect(h.sensor.occupied).toBe(false);
  });
});
