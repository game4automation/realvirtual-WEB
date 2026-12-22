// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { AABB } from '../src/core/engine/rv-aabb';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { markTestScopeMU, testScopeOwnsMU } from '../src/core/engine/rv-test-scope-mu';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { ensureMuCommandsRegistered } from '../src/plugins/mu-interaction-plugin';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { testScopeOf } from '../src/core/testing/rv-test-scope';
import { isTestScopeMU, rollbackTestScopeMU } from '../src/core/engine/rv-test-scope-mu';
import type { RVSource } from '../src/core/engine/rv-source';
import { queryValue } from './helpers/query-value';

function harness() {
  const scene = new Scene();
  const root = new Object3D();
  root.name = 'Line';
  scene.add(root);
  const registry = new NodeRegistry();
  registry.registerNode('Line', root);
  const tm = new RVTransportManager();
  const kernel = { mode: 'continuous' };
  const viewer = { scene, registry, transportManager: tm, simulationKernel: kernel } as unknown as RVViewer;
  const add = (name: string, x: number, y = 0, z = 0) => {
    const node = new Object3D();
    node.name = name;
    node.position.set(x, y, z);
    root.add(node);
    registry.registerNode(`Line/${name}`, node);
    const mu = new RVMovingUnit(node, 'TestSource', new Vector3(0.05, 0.05, 0.05));
    tm.mus.push(mu);
    return mu;
  };
  ensureMuCommandsRegistered();
  const list = async (args: Record<string, unknown> = {}) => JSON.parse(await queryValue(viewer, 'mu.list', args));
  return { viewer, root, registry, tm, kernel, add, list };
}

afterEach(() => { commandRegistry.attachViewer(undefined); vi.restoreAllMocks(); });

describe('mu.list', () => {
  it('lists current MUs through the read door with Unity millimetres and scope marks', async () => {
    const h = harness();
    const mu = h.add('Pallet', -1, 2, -3);
    markTestScopeMU(mu, 'scope');
    const result = await h.list();
    expect(result).toMatchObject({ total: 1, truncated: false, mus: [{
      id: mu.id, path: 'Line/Pallet', position: [1000, 2000, -3000],
      sourceName: 'TestSource', createdByTestScope: true,
    }] });
  });

  it('filters by subtree and proximity, including the radius boundary', async () => {
    const h = harness();
    const mu = h.add('One', -1);
    h.add('Other', -3);
    expect((await h.list({ path: 'Line/One' })).mus.map((m: { id: number }) => m.id)).toEqual([mu.id]);
    expect((await h.list({ path: 'Line' })).total).toBe(2);
    expect((await h.list({ near: [900, 0, 0], radiusMm: 100 })).total).toBe(1);
    expect((await h.list({ near: [-1000, 0, 0], radiusMm: 1 })).total).toBe(0);
  });

  it('reads sensor occupation without recomputing collisions', async () => {
    const h = harness();
    const mu = h.add('One', 0);
    h.add('Other', 1);
    const node = new Object3D();
    node.name = 'Sensor';
    h.root.add(node);
    h.registry.registerNode('Line/Sensor', node);
    const sensor = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(0.1, 0.1, 0.1)));
    sensor.occupiedMU = mu;
    h.tm.sensors.push(sensor);
    expect((await h.list({ sensor: 'Line/Sensor' })).mus.map((m: { id: number }) => m.id)).toEqual([mu.id]);
    sensor.occupiedMU = null;
    expect((await h.list({ sensor: 'Line/Sensor' })).total).toBe(0);
  });

  it('caps results while reporting the full matching total', async () => {
    const h = harness();
    for (let i = 0; i < 205; i++) h.add(`MU${i}`, i);
    const result = await h.list();
    expect(result.total).toBe(205);
    expect(result.mus).toHaveLength(200);
    expect(result.truncated).toBe(true);
    expect(result.mus[0].createdByTestScope).toBe(false);
  });

  it('reads available DES state and names the refusal when no state exists', async () => {
    const h = harness();
    h.add('One', 0);
    h.kernel.mode = 'des';
    expect((await h.list()).total).toBe(1);
    Object.assign(h.viewer, { transportManager: null });
    expect(JSON.stringify(await h.list())).toContain('des-not-supported');
  });

  it.each([
    [{ sensor: 3 }, 'sensor'], [{ path: '' }, 'path'],
    [{ near: [1, 2] }, 'near'], [{ near: [0, 0, 0] }, 'radiusMm'],
    [{ radiusMm: -1 }, 'radiusMm'], [{ radiusMm: 1 }, 'near'],
    [{ sensor: 'missing' }, 'sensor'], [{ path: 'missing' }, 'path'],
  ])('names invalid arguments: %j', async (args, name) => {
    expect(JSON.stringify(await harness().list(args))).toContain(name);
  });
});


describe('mu.spawn', () => {
  function spawning() {
    const h = harness();
    Object.assign(h.viewer, { modes: { activeMode: 'commissioning' } });
    const node = new Object3D();
    node.name = 'Source';
    h.root.add(node);
    h.registry.registerNode('Line/Source', node);
    const template = new Object3D();
    template.userData.realvirtual = { MUData: { Fields: [
      { Name: 'Count', Type: 'Int', ShowOnLabel: false },
    ] } };
    const source = { node, muTemplate: template, useInstancing: false, Created: 0, canSpawn: () => true } as unknown as RVSource;
    h.tm.sources.push(source);
    const write = vi.fn((..._args: unknown[]) => true);
    // The write path goes through the store's script door since plan-2464 4b (rv-mu-data-access.ts writeMUData).
    const script = (_h: unknown, _op: string, [id, field, value]: unknown[], writer: string) => write(id, field, value, writer);
    Object.assign(h.viewer, { getPlugin: () => ({ handle: { active: true, store: { setField: write, script } } }) });
    const hook = vi.fn();
    const spawn = vi.spyOn(h.tm, 'spawnFromSource').mockImplementation(() => {
      const mu = h.add('Spawned', 0);
      source.Created++;
      hook(mu);
      return mu;
    });
    const execute = (args: Record<string, unknown>) => commandRegistry.execute('mu.spawn', {
      source: 'Line/Source', at: { position: [1000, 2000, -3000] }, ...args,
    }, { origin: 'mcp', viewer: h.viewer });
    return { ...h, source, write, hook, spawn, execute };
  }

  it('places at Unity millimetres without booking or marking an unscoped MU', async () => {
    const h = spawning();
    const scope = testScopeOf(h.viewer);
    const token = scope.begin('unscoped');
    const result = await h.execute({});
    expect(result).toMatchObject({ ok: true, value: { position: [1000, 2000, -3000] } });
    expect(h.tm.mus[0].node.position.toArray()).toEqual([-1, 2, -3]);
    expect(isTestScopeMU(h.tm.mus[0])).toBe(false);
    await scope.end(token);
    expect(h.tm.mus).toHaveLength(1);
  });

  it.each(['path', 'sensor'])('places at a %s node', async kind => {
    const h = spawning();
    const node = new Object3D();
    node.position.set(-4, 5, 6);
    h.root.add(node);
    h.registry.registerNode('Line/Target', node);
    if (kind === 'sensor') h.tm.sensors.push(new RVSensor(node, AABB.fromHalfSize(node, new Vector3(1, 1, 1))));
    expect(await h.execute({ at: { [kind]: 'Line/Target' } })).toMatchObject({ ok: true, value: { position: [4000, 5000, 6000] } });
  });

  it.each(['end', 'mode', 'physics', 'pagehide'])('rolls back after %s', async kind => {
    const h = spawning();
    const scope = testScopeOf(h.viewer);
    const token = scope.begin(kind);
    expect((await h.execute({ scope: token })).ok).toBe(true);
    const mu = h.tm.mus[0];
    if (kind === 'mode') Object.assign(h.viewer, { modes: { activeMode: 'editor' } });
    if (kind === 'physics') mu.owner = 'rapier';
    if (kind === 'pagehide') scope.abortSync('pagehide');
    else await scope.end(token);
    expect(h.tm.hasMU(mu)).toBe(false);
    rollbackTestScopeMU(h.tm, mu, token);
    expect(h.tm.mus).toHaveLength(0);
  });

  it('makes engine rollback a no-op after sink consumption', async () => {
    const h = spawning();
    const scope = testScopeOf(h.viewer);
    const token = scope.begin('sink');
    await h.execute({ scope: token });
    const mu = h.tm.mus[0];
    h.tm.removeMU(mu);
    rollbackTestScopeMU(h.tm, mu, token);
    const result = await scope.end(token);
    expect(result.reverted).toEqual([`Spawned MU ${mu.id}`]);
    expect(result.leftovers).toEqual([]);
    expect(h.tm.mus).toHaveLength(0);
  });

  it.each([{ Missing: 1 }, { Count: 'one' }, { Count: 1.5 }])('refuses invalid declared data without side effects: %j', async data => {
    const h = spawning();
    const before = h.source.Created;
    expect(await h.execute({ data })).toMatchObject({ ok: false });
    expect(h.source.Created).toBe(before);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.hook).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
    expect(h.tm.mus).toEqual([]);
  });

  it('accepts a declared value and writes it to the created MU', async () => {
    const h = spawning();
    expect(await h.execute({ data: { Count: 7 } })).toMatchObject({ ok: true });
    expect(h.write).toHaveBeenCalledWith(h.tm.mus[0].id, 'Count', 7, 'mcp:mu.data.set');
    expect(h.source.Created).toBe(1);
    expect(h.hook).toHaveBeenCalledTimes(1);
  });

  it.each(['pool', 'follower'])('refuses the %s guard before spawning', async guard => {
    const h = spawning();
    if (guard === 'pool') h.source.useInstancing = true;
    else h.tm.preplacedActivationBlocked = true;
    expect(await h.execute({})).toMatchObject({ ok: false });
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.source.Created).toBe(0);
  });

  it('refuses when the scope closes while feature activation is pending', async () => {
    const h = spawning();
    const scope = testScopeOf(h.viewer);
    const token = scope.begin('activation');
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    Object.assign(h.viewer, { features: {
      isDeclared: () => true, isActive: () => false,
      ensure: () => { entered(); return pending; },
    } });
    const result = h.execute({ scope: token, data: { Count: 1 } });
    await started;
    let finish!: () => void;
    scope.book(token, { description: 'block cleanup', stillMine: () => true,
      revert: () => new Promise<void>(resolve => { finish = resolve; }) });
    const ending = scope.end(token);
    expect(scope.isClosing).toBe(true);
    release();
    expect(await result).toMatchObject({ ok: false });
    expect(h.spawn).not.toHaveBeenCalled();
    finish();
    await ending;
  });

  it('does not let foreign or later tokens remove an earlier scope MU', async () => {
    const h = spawning();
    const scope = testScopeOf(h.viewer);
    const earlier = scope.begin('earlier');
    await h.execute({ scope: earlier });
    const mu = h.tm.mus[0];
    rollbackTestScopeMU(h.tm, mu, 'foreign');
    expect(h.tm.hasMU(mu)).toBe(true);
    expect(testScopeOwnsMU(mu, earlier)).toBe(true);
    // Retain the earlier MU deliberately to probe a later scope's ownership.
    vi.spyOn(h.tm, 'removeMU').mockImplementationOnce(() => {});
    scope.abortSync('pagehide');
    const later = scope.begin('later');
    rollbackTestScopeMU(h.tm, mu, later);
    expect(h.tm.hasMU(mu)).toBe(true);
    await scope.end(later);
    rollbackTestScopeMU(h.tm, mu, earlier);
  });

  it('rejects spawn through web_query and pins registry classes', async () => {
    const h = spawning();
    expect(commandClassOf(commandRegistry.get('mu.list')!)).toBe('read');
    expect(commandClassOf(commandRegistry.get('mu.spawn')!)).toBe('sim');
    const result = JSON.parse(await queryValue(h.viewer, 'mu.spawn', {
      source: 'Line/Source', at: { position: [0, 0, 0] },
    }));
    expect(result).toMatchObject({ ok: false });
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it.each(['path', 'sensor'])('resolves exact #id source and %s target addresses', async kind => {
    const h = spawning();
    setNodeId(h.source.node, 'source-id');
    h.registry.registerNodeId(h.source.node, '');
    const target = new Object3D();
    target.position.set(-4, 5, 6);
    h.root.add(target);
    setNodeId(target, 'target-id');
    h.registry.registerNodeId(target, '');
    if (kind === 'sensor') h.tm.sensors.push(new RVSensor(target, AABB.fromHalfSize(target, new Vector3(1, 1, 1))));
    expect(await h.execute({ source: '#source-id', at: { [kind]: '#target-id' } }))
      .toMatchObject({ ok: true, value: { position: [4000, 5000, 6000] } });
  });

  it('redacts scope tokens in success and refusal registry events', async () => {
    const h = spawning();
    const scope = testScopeOf(h.viewer);
    const token = scope.begin('redaction');
    const events: unknown[] = [];
    const off = commandRegistry.onExecuted(event => { events.push(event); });
    try {
      expect(await h.execute({ scope: token })).toMatchObject({ ok: true });
      expect(await h.execute({ scope: token, source: 'missing' })).toMatchObject({ ok: false });
      expect(events).toHaveLength(2);
      expect(JSON.stringify(events)).not.toContain(token);
    } finally { off(); await scope.end(token); }
  });

  it('refuses a wrong token and DES before creating an MU', async () => {
    const h = spawning();
    expect(await h.execute({ scope: 'wrong' })).toMatchObject({ ok: false });
    h.kernel.mode = 'des';
    expect(await h.execute({})).toMatchObject({ ok: false, reason: 'des-not-supported' });
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it.each([
    [{ at: { position: [1, 2] } }, 'at.position'],
    [{ at: { path: '' } }, 'at.path'],
    [{ at: { sensor: 'missing' } }, 'at.sensor'],
    [{ source: 'missing' }, 'source'],
    [{ data: { value: [] } }, 'data'],
  ])('names invalid parts %j', async (args, part) => {
    const h = spawning();
    const result = await h.execute(args);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(part);
    expect(h.spawn).not.toHaveBeenCalled();
  });
});
