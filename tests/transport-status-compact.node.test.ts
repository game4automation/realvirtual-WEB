// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * transport-status-compact.node.test.ts — the answer of the read command
 * `transport.status` is compact by default.
 *
 * The answer used to spread every own property of each MU, Source and Sink
 * (`serializeProps`) plus world boxes into the result: tens of kilobytes per
 * carrier, which floods a model that only wants to know "where is each carrier
 * and is the line jammed". The default answer is now a fixed, small row per MU;
 * the old answer stays reachable unchanged with `verbose: true`.
 *
 *  (a) exact key set of a compact MU / source / sink / stopper / zone row;
 *  (b) a size bound that is about the SHAPE: bytes per MU row stay below a
 *      small fixed number and no `serializeProps` key leaks;
 *  (c) `verbose: true` deep-equals the old answer (frozen copy below);
 *  (d) `limit` cuts `mus[]` and reports the rest as `musOmitted`, while the
 *      counters keep covering every MU.
 *
 * Real engine objects (transport manager, MUs, surface, source, sink, stopper,
 * zone, node registry), reached through the command registry's read door.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { InstancedMovingUnit, RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVSource } from '../src/core/engine/rv-source';
import { RVSink } from '../src/core/engine/rv-sink';
import { RVTransportStopper } from '../src/core/engine/rv-transport-stopper';
import { RVZone } from '../src/core/engine/rv-zone';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { RVDrive } from '../src/core/engine/rv-drive';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { physicsDiagnostics } from '../src/core/engine/rv-physics-registry';
import { serializeProps } from '../src/plugins/mcp-bridge/rv-mcp-serialize';
import { queryValue } from './helpers/query-value';

const MU_HALF = new Vector3(0.05, 0.05, 0.05);
const MU_KEYS = ['id', 'name', 'state', 'surface', 'position', 'speed'];
/** Upper bound of one compact MU row in serialized bytes — a statement about the shape. */
const MAX_BYTES_PER_MU = 220;

function named(scene: Scene, name: string, x = 0): Object3D {
  const node = new Object3D();
  node.name = name;
  node.position.set(x, 0, 0);
  scene.add(node);
  return node;
}

function surfaceAt(scene: Scene, name: string, x: number, speed: number): RVTransportSurface {
  const node = named(scene, name, x);
  node.position.y = -0.1;
  const s = new RVTransportSurface(node, AABB.fromHalfSize(node, new Vector3(2, 0.05, 0.5)));
  s.TransportDirection.set(1, 0, 0);
  s.Radial = false;
  s.reapplyConfig();
  s.initTransport();
  s.drive = { currentSpeed: speed, name: 'd' } as unknown as RVDrive;
  return s;
}

function mu(scene: Scene, name: string, x: number): RVMovingUnit {
  return new RVMovingUnit(named(scene, name, x), 'src', MU_HALF.clone());
}

interface Fixture {
  viewer: RVViewer;
  tm: RVTransportManager;
  mus: Record<'moving' | 'stopped' | 'blocked' | 'gripped' | 'zoneHeld' | 'physics' | 'free', RVMovingUnit>;
}

function fixture(extraMus = 0): Fixture {
  const scene = new Scene();
  scene.name = 'Cell';
  const tm = new RVTransportManager();
  const registry = new NodeRegistry();
  const reg = (path: string, node: Object3D): void => registry.registerNode(path, node);

  const belt = surfaceAt(scene, 'Belt', 0, 250);
  const idle = surfaceAt(scene, 'Idle', 10, 0);
  tm.surfaces.push(belt, idle);
  reg('Cell/Belt', belt.node);
  reg('Cell/Idle', idle.node);

  const source = new RVSource(named(scene, 'Source', -2));
  source.Created = 7;
  tm.sources.push(source);
  reg('Cell/Source', source.node);

  const sinkNode = named(scene, 'Sink', 20);
  const sink = new RVSink(sinkNode, AABB.fromHalfSize(sinkNode, new Vector3(0.2, 0.2, 0.2)));
  tm.sinks.push(sink);
  reg('Cell/Sink', sink.node);

  const stopper = new RVTransportStopper(named(scene, 'Stopper', 1));
  tm.stoppers.add(stopper);

  const zone = new RVZone(named(scene, 'Zone', 5));
  tm.zones.add(zone);

  const moving = mu(scene, 'Pallet_moving', 0.123456789);
  moving.currentSurface = belt;
  const stopped = mu(scene, 'Pallet_stopped', 10);
  stopped.currentSurface = idle;
  const blocked = mu(scene, 'Pallet_blocked', 0.5);
  blocked.currentSurface = belt;
  blocked.blocked = true;
  const gripped = mu(scene, 'Pallet_gripped', 3);
  gripped.heldBy = 'grip';
  const zoneHeld = mu(scene, 'Pallet_zone', 5);
  zoneHeld.currentSurface = belt;
  zoneHeld.heldBy = 'zone';
  const physics = mu(scene, 'Pallet_physics', 6);
  physics.owner = 'rapier';
  const free = mu(scene, 'Pallet_free', 7);
  tm.mus.push(moving, stopped, blocked, gripped, zoneHeld, physics, free);
  for (let i = 0; i < extraMus; i++) tm.mus.push(mu(scene, `Extra_${i}`, 30 + i));
  scene.updateMatrixWorld(true);

  const viewer = {
    transportManager: tm, registry, scene,
    modes: { activeMode: 'hmi', has: () => true }, getPlugin: () => undefined,
  } as unknown as RVViewer;
  return { viewer, tm, mus: { moving, stopped, blocked, gripped, zoneHeld, physics, free } };
}

/**
 * The answer as it was before the compact default — a frozen copy of the old
 * `queryTransportStatus()` body. `verbose: true` must keep returning exactly this.
 */
function legacyAnswer(tm: RVTransportManager): unknown {
  let physicsOwnedCount = 0;
  for (const m of tm.mus) if (m.owner !== 'transport') physicsOwnedCount++;
  return JSON.parse(JSON.stringify({
    totalSpawned: tm.totalSpawned,
    totalConsumed: tm.totalConsumed,
    activeMUs: tm.mus.length,
    blockedMuCount: tm.blockedMuCount,
    physicsOwnedCount,
    physicsBodies: physicsDiagnostics.bodies,
    physicsKinematicBodies: physicsDiagnostics.kinematicBodies,
    stoppers: [...tm.stoppers].map(stopper => ({
      name: stopper.node.name,
      enabled: stopper.Enabled,
      bounds: { min: stopper.bounds.min.toArray(), max: stopper.bounds.max.toArray() },
    })),
    zones: [...tm.zones].map(zone => ({
      name: zone.node.name,
      effects: { detect: zone.Detect, block: zone.Block, hold: zone.Hold },
      activation: zone.Activation,
      active: zone.active,
      occupied: zone.occupied,
      held: zone.held.map(m => m.getName()),
      bounds: { min: zone.bounds.min.toArray(), max: zone.bounds.max.toArray() },
    })),
    mus: tm.mus.map(m => ({
      id: m.id,
      name: m.getName(),
      ...serializeProps(m, 1),
      bounds: { min: m.aabb.min.toArray(), max: m.aabb.max.toArray() },
    })),
    sources: tm.sources.map(src => ({ name: src.node.name, ...serializeProps(src, 1) })),
    sinks: tm.sinks.map(sink => ({ name: sink.node.name, ...serializeProps(sink, 1) })),
  }));
}

interface CompactMu { id: number; name: string; state: string; surface: string | null; position: number[]; speed: number | null }
interface Compact {
  totalSpawned: number; totalConsumed: number; activeMUs: number; blockedMuCount: number;
  physicsOwnedCount: number; physicsBodies: number; physicsKinematicBodies: number;
  mus: CompactMu[]; musOmitted?: number;
  sources: Record<string, unknown>[]; sinks: Record<string, unknown>[];
  stoppers: Record<string, unknown>[]; zones: Record<string, unknown>[];
  detail?: string;
}

async function status(viewer: RVViewer, args: Record<string, unknown> = {}): Promise<Compact> {
  return JSON.parse(await queryValue(viewer, 'transport.status', args)) as Compact;
}

const managers: RVTransportManager[] = [];
afterEach(() => {
  commandRegistry.attachViewer(undefined);
  for (const tm of managers.splice(0)) tm.reset(true);
});

describe('transport.status — compact default answer', { timeout: 30_000 }, () => {
  it('declares verbose and limit on the read-only command', async () => {
    await status(fixture().viewer);
    const d = commandRegistry.get('transport.status')!;
    expect(d.readOnly).toBe(true);
    expect(d.argsSchema).toEqual({ verbose: 'boolean', limit: 'number' });
  });

  it('(a) answers one small fixed row per MU', async () => {
    const f = fixture();
    const s = await status(f.viewer);
    expect(s.mus).toHaveLength(7);
    for (const row of s.mus) expect(Object.keys(row)).toEqual(MU_KEYS);
    const by = (m: RVMovingUnit): CompactMu => s.mus.find((r) => r.id === m.id)!;

    expect(by(f.mus.moving)).toEqual({
      id: f.mus.moving.id, name: 'Pallet_moving', state: 'moving',
      surface: 'Cell/Belt', position: [0.123, 0, 0], speed: 250,
    });
    expect(by(f.mus.stopped)).toMatchObject({ state: 'stopped', surface: 'Cell/Idle', speed: 0 });
    expect(by(f.mus.blocked)).toMatchObject({ state: 'blocked', surface: 'Cell/Belt', speed: 0 });
    expect(by(f.mus.gripped)).toMatchObject({ state: 'gripped', surface: null, speed: 0 });
    expect(by(f.mus.zoneHeld)).toMatchObject({ state: 'held-zone', surface: 'Cell/Belt', speed: 0 });
    expect(by(f.mus.physics)).toMatchObject({ state: 'physics', surface: null, speed: null });
    // The reading the guides rely on: a carrier no surface drives shows `surface: null`.
    expect(by(f.mus.free)).toMatchObject({ state: 'stopped', surface: null, speed: 0 });
  });

  it('(a) keeps the counters and answers small rows for sources, sinks, stoppers and zones', async () => {
    const f = fixture();
    f.tm.totalSpawned = 9;
    f.tm.totalConsumed = 2;
    const s = await status(f.viewer);
    expect(s).toMatchObject({
      totalSpawned: 9, totalConsumed: 2, activeMUs: 7, blockedMuCount: 1, physicsOwnedCount: 1,
      physicsBodies: physicsDiagnostics.bodies, physicsKinematicBodies: physicsDiagnostics.kinematicBodies,
    });
    expect(s.musOmitted).toBeUndefined();
    // `address` is the node's stored address; these fixture nodes carry no NodeId, so it is null.
    expect(s.sources).toEqual([{ name: 'Source', path: 'Cell/Source', address: null, enabled: true, created: 7 }]);
    expect(s.sinks).toEqual([{ name: 'Sink', path: 'Cell/Sink', address: null, enabled: true }]);
    expect(s.stoppers).toEqual([{ name: 'Stopper', enabled: true }]);
    expect(s.zones).toHaveLength(1);
    expect(Object.keys(s.zones[0])).toEqual(['name', 'active', 'occupied', 'held', 'effects']);
    expect(s.zones[0]).toMatchObject({ name: 'Zone', held: [], effects: { detect: true, block: false, hold: false } });
  });

  it('(b) stays small per MU and leaks no serialized object', async () => {
    const f = fixture(40);
    const s = await status(f.viewer);
    const verbose = legacyAnswer(f.tm) as { mus: Record<string, unknown>[]; sources: Record<string, unknown>[]; sinks: Record<string, unknown>[] };
    expect(s.mus).toHaveLength(47);
    for (const row of s.mus) expect(JSON.stringify(row).length).toBeLessThan(MAX_BYTES_PER_MU);

    // No key the old spread produced survives outside the fixed sets.
    const leakedMu = new Set(verbose.mus.flatMap((m) => Object.keys(m)).filter((k) => !MU_KEYS.includes(k)));
    expect(leakedMu.size).toBeGreaterThan(5);
    for (const row of s.mus) for (const k of Object.keys(row)) expect(leakedMu.has(k)).toBe(false);
    for (const row of [...s.sources, ...s.sinks, ...s.stoppers, ...s.zones]) {
      expect(row).not.toHaveProperty('bounds');
      expect(row).not.toHaveProperty('aabb');
      expect(row).not.toHaveProperty('node');
    }
    expect(Object.keys(s.sources[0])).toEqual(['name', 'path', 'address', 'enabled', 'created']);
    expect(Object.keys(s.sinks[0])).toEqual(['name', 'path', 'address', 'enabled']);
    // Numbers are rounded: no long float tails in the answer.
    expect(JSON.stringify(s)).not.toMatch(/\d\.\d{4,}/);
  });

  it('(c) verbose:true returns exactly the old answer', async () => {
    const f = fixture(3);
    const s = JSON.parse(await queryValue(f.viewer, 'transport.status', { verbose: true })) as unknown;
    expect(s).toEqual(legacyAnswer(f.tm));
  });

  it('(d) limit cuts mus[] and reports the rest, counters cover all', async () => {
    const f = fixture(200);
    const all = f.tm.mus.length;
    const byDefault = await status(f.viewer);
    expect(byDefault.mus).toHaveLength(100);
    expect(byDefault.musOmitted).toBe(all - 100);
    expect(byDefault.activeMUs).toBe(all);
    expect(byDefault.blockedMuCount).toBe(1);
    expect(byDefault.physicsOwnedCount).toBe(1);

    const three = await status(f.viewer, { limit: 3 });
    expect(three.mus.map((m) => m.id)).toEqual(f.tm.mus.slice(0, 3).map((m) => m.id));
    expect(three.musOmitted).toBe(all - 3);
    expect(three.activeMUs).toBe(all);

    const wide = await status(f.viewer, { limit: 1000 });
    expect(wide.mus).toHaveLength(all);
    expect(wide.musOmitted).toBeUndefined();

    // verbose is not cut unless a limit is given explicitly.
    const verbose = JSON.parse(await queryValue(f.viewer, 'transport.status', { verbose: true })) as { mus: unknown[]; musOmitted?: number };
    expect(verbose.mus).toHaveLength(all);
    expect(verbose.musOmitted).toBeUndefined();
    const verboseCut = JSON.parse(await queryValue(f.viewer, 'transport.status', { verbose: true, limit: 2 })) as { mus: unknown[]; musOmitted?: number };
    expect(verboseCut.mus).toHaveLength(2);
    expect(verboseCut.musOmitted).toBe(all - 2);
  });

  it('keeps the empty-scene answer', async () => {
    const viewer = { modes: { activeMode: 'hmi', has: () => true }, getPlugin: () => undefined } as unknown as RVViewer;
    expect(JSON.parse(await queryValue(viewer, 'transport.status'))).toEqual({ error: 'No transport manager' });
  });
});

/**
 * Pooled MUs: built the way the engine builds them — a Source whose template is
 * not cloned (`preferCloneMU = false`) spawns `InstancedMovingUnit`s from the MU
 * pool on `tm.update()`. An instanced MU has no `heldBy` (only `RVMovingUnit`
 * does), so it can be moving / stopped / blocked / physics, never held or gripped.
 */
function instancedFixture(count: number) {
  const scene = new Scene();
  scene.name = 'Cell';
  const tm = new RVTransportManager();
  tm.scene = scene;
  managers.push(tm);
  tm.preferCloneMU = false;
  const registry = new NodeRegistry();

  const node = named(scene, 'Source', 10);
  const template = new Mesh(new BoxGeometry(0.2, 0.3, 0.4), new MeshBasicMaterial());
  template.name = 'Part';
  scene.add(template);
  scene.updateMatrixWorld(true);
  const source = new RVSource(node);
  source.muName = template.name;
  source.sourceIsTemplate = false;
  source.spawnParent = scene;
  source.spawnMode = 'Interval';
  source.spawnInterval = 0.01;
  (source as unknown as { _buildMarker: () => void })._buildMarker = () => {}; // needs a DOM canvas
  source.setTemplate(template);
  tm.sources.push(source);
  registry.registerNode('Cell/Source', node);
  for (let i = 0; i < 20 && tm.mus.length < count; i++) tm.update(0.02);
  expect(tm.mus.length).toBeGreaterThanOrEqual(count);
  source.Enabled = false;

  // Surfaces only after spawning, so the update ticks above never moved the MUs.
  const belt = surfaceAt(scene, 'Belt', 0, 250);
  const idle = surfaceAt(scene, 'Idle', 10, 0);
  tm.surfaces.push(belt, idle);
  registry.registerNode('Cell/Belt', belt.node);
  registry.registerNode('Cell/Idle', idle.node);
  scene.updateMatrixWorld(true);

  const mus = tm.mus.slice(0, count) as InstancedMovingUnit[];
  for (const m of mus) expect(m).toBeInstanceOf(InstancedMovingUnit);
  const viewer = {
    transportManager: tm, registry, scene,
    modes: { activeMode: 'hmi', has: () => true }, getPlugin: () => undefined,
  } as unknown as RVViewer;
  return { viewer, tm, belt, idle, mus };
}

describe('transport.status — pooled (instanced) MUs', { timeout: 30_000 }, () => {
  it('answers the compact row with state, surface, rounded position and speed', async () => {
    const f = instancedFixture(4);
    const [moving, stopped, blocked, physics] = f.mus;
    moving.setPosition(new Vector3(0.123456789, 0.5, -1.98765));
    moving.currentSurface = f.belt;
    stopped.setPosition(new Vector3(10, 0, 0));
    stopped.currentSurface = f.idle;
    blocked.setPosition(new Vector3(0.5, 0, 0));
    blocked.currentSurface = f.belt;
    blocked.blocked = true;
    physics.setPosition(new Vector3(6, 1, 0));
    physics.owner = 'rapier';

    const s = await status(f.viewer);
    const by = (m: InstancedMovingUnit): CompactMu => s.mus.find((r) => r.id === m.id)!;
    for (const m of f.mus) expect(Object.keys(by(m))).toEqual(MU_KEYS);

    expect(by(moving)).toEqual({
      id: moving.id, name: moving.getName(), state: 'moving',
      surface: 'Cell/Belt', position: [0.123, 0.5, -1.988], speed: 250,
    });
    expect(by(stopped)).toEqual({
      id: stopped.id, name: stopped.getName(), state: 'stopped',
      surface: 'Cell/Idle', position: [10, 0, 0], speed: 0,
    });
    expect(by(blocked)).toMatchObject({ state: 'blocked', surface: 'Cell/Belt', position: [0.5, 0, 0], speed: 0 });
    expect(by(physics)).toMatchObject({ state: 'physics', surface: null, position: [6, 1, 0], speed: null });
    expect(s.activeMUs).toBe(f.tm.mus.length);
    expect(s.physicsOwnedCount).toBe(1);
  });

  it('reports an instanced MU on no surface as stopped with surface null', async () => {
    const f = instancedFixture(1);
    const s = await status(f.viewer);
    expect(s.mus.find((r) => r.id === f.mus[0].id)).toMatchObject({ state: 'stopped', surface: null, speed: 0 });
  });

  it('verbose:true answers without throwing and lists the instanced MUs', async () => {
    const f = instancedFixture(3);
    const raw = await queryValue(f.viewer, 'transport.status', { verbose: true });
    const v = JSON.parse(raw) as { activeMUs: number; mus: { id: number; name: string }[] };
    expect(v.activeMUs).toBe(f.tm.mus.length);
    expect(v.mus).toHaveLength(f.tm.mus.length);
    for (const m of f.mus) expect(v.mus.find((r) => r.id === m.id)?.name).toBe(m.getName());
  });
});
