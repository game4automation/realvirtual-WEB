// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { RVGrip } from '../src/core/engine/rv-grip';
import { RVMovingUnit, type InstancedMovingUnit } from '../src/core/engine/rv-mu';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { AABB } from '../src/core/engine/rv-aabb';
import { loadMu } from '../src/core/engine/rv-mu-load';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { node, sceneToGlb } from './helpers/migrate-769-fixtures';

afterEach(() => { vi.restoreAllMocks(); clearAllProblems(); });

function cell(withSensor = true) {
  const scene = new Scene(), tm = new RVTransportManager(); tm.scene = scene;
  const grip = new RVGrip(new Object3D()); scene.add(grip.node);
  grip.OneBitControl = false; grip.GripRange = 1000;
  grip.allMUs = () => tm.mus; grip.allGrips = () => tm.grips;
  grip.loadHost = tm; tm.grips.push(grip);
  const sensorNode = new Object3D(); scene.add(sensorNode);
  const sensor = new RVSensor(sensorNode, AABB.fromHalfSize(sensorNode, new Vector3(1, 1, 1)));
  if (withSensor) grip.PartToGrip = sensor;
  grip.reapplyConfig();
  const add = (x: number, name = 'Part', half = 0.01) => {
    const n = new Object3D(); n.name = name; n.position.x = x; scene.add(n);
    n.updateWorldMatrix(true, false);
    const mu = new RVMovingUnit(n, 'test', new Vector3(half, half, half));
    tm.mus.push(mu); return mu;
  };
  return { scene, tm, grip, sensor, add };
}

type GripSearch = { findNearestMU(): RVMovingUnit | InstancedMovingUnit | null; collectCandidates(): unknown };

describe('Grip.MaxPickCount', () => {
  it('defaults to the unchanged nearest-only sensor path, without expanding active candidates', () => {
    const { grip, sensor, tm, add } = cell();
    const occupied = add(0.5), closerActive = add(0.1), carrier = add(3), passive = add(0.8);
    expect(loadMu(passive, carrier, tm)).toBe(true);
    sensor.occupiedMU = occupied;
    const search = grip as unknown as GripSearch;
    const nearest = vi.spyOn(search, 'findNearestMU');
    const collect = vi.spyOn(search, 'collectCandidates');
    expect(grip.MaxPickCount).toBe(1);
    grip.pick();
    expect(nearest).toHaveBeenCalledOnce();
    expect(nearest.mock.results[0].value).toBe(occupied);
    expect(collect).not.toHaveBeenCalled();
    expect(grip.grippedMUs).toEqual([occupied]);
    expect(closerActive.isGripped).toBe(false); expect(passive.loadedOn).toBe(carrier);
  });

  it.each([3, 6])('picks the nearest %i of six sensor candidates, including non-occupied active MUs', count => {
    const { grip, sensor, add } = cell();
    const parts = [0.6, 0.2, 0.5, 0.1, 0.4, 0.3].map(x => add(x));
    sensor.occupiedMU = parts[0]; grip.MaxPickCount = count;
    grip.pick();
    const ordered = [parts[3], parts[1], parts[5], parts[4], parts[2], parts[0]];
    expect(grip.grippedMUs).toEqual(ordered.slice(0, count));
    for (const mu of ordered.slice(count)) expect(mu.isGripped).toBe(false);
    for (const mu of grip.grippedMUs) expect(mu.node.parent).toBe(grip.node);
  });

  it('uses collider-to-point distance and GripRange in mm without a sensor', () => {
    const { grip, add } = cell(false);
    const fartherOrigin = add(0.5, 'Large', 0.4), nearerOrigin = add(0.3), outside = add(1.02);
    grip.MaxPickCount = 6; grip.GripRange = 1000;
    grip.pick();
    expect(grip.grippedMUs).toEqual([fartherOrigin, nearerOrigin]);
    expect(outside.isGripped).toBe(false);
  });

  it('filters each candidate by sensor overlap, tag, removal, holder and physics owner', () => {
    const { grip, sensor, tm, add, scene } = cell();
    sensor.LimitSensorToTag = 'Wanted';
    const free = add(0.2), outside = add(1.02), wrongTag = add(0.3), removed = add(0.4);
    const held = add(0.5), falling = add(0.6), connected = add(0.7);
    for (const mu of [free, outside, removed, held, falling, connected]) mu.node.userData.tag = 'Wanted';
    removed.markedForRemoval = true; falling.owner = 'rapier'; connected.heldBy = 'connection';
    const other = new RVGrip(new Object3D()); scene.add(other.node); tm.grips.push(other);
    other.allMUs = () => [held]; other.GripRange = 1000; other.pick();
    expect(other.grippedMUs).toEqual([held]);
    sensor.occupiedMU = wrongTag; grip.MaxPickCount = 6;
    grip.pick();
    expect(grip.grippedMUs).toEqual([free]);
    expect(other.grippedMUs).toEqual([held]); expect(held.node.parent).toBe(other.node);
    for (const mu of [outside, wrongTag, removed, falling]) expect(mu.isGripped).toBe(false);
    expect(connected.heldBy).toBe('connection');
  });

  it('finds recursive passive loads even below filtered/outside roots and deduplicates the union', () => {
    const { grip, sensor, tm, add } = cell();
    const carrier = add(3), middle = add(2), nested = add(0.2), sibling = add(0.4);
    expect(loadMu(middle, carrier, tm)).toBe(true);
    expect(loadMu(nested, middle, tm)).toBe(true);
    expect(loadMu(sibling, carrier, tm)).toBe(true);
    carrier.markedForRemoval = true; sensor.LimitSensorToTag = 'Wanted';
    nested.node.userData.tag = sibling.node.userData.tag = 'Wanted';
    // The same object arrives through all three sources: active roots, loads and sensor.
    tm.mus.push(nested, carrier); sensor.occupiedMU = nested;
    const update = vi.spyOn(nested, 'updateAABB');
    expect((grip as unknown as GripSearch).collectCandidates()).toEqual([nested, sibling]);
    expect(update).toHaveBeenCalledOnce();
    grip.MaxPickCount = 6; grip.pick();
    expect(grip.grippedMUs).toEqual([nested, sibling]);
    expect(nested.loadedOn).toBeNull(); expect(sibling.loadedOn).toBeNull();
    expect(middle.loadedOn).toBe(carrier);
    expect(new Set(grip.grippedMUs).size).toBe(2);
  });

  it('includes an occupied MU absent from the transport inventory, with its recursive loads', () => {
    const { grip, sensor, tm, add } = cell();
    const occupied = add(0.4), load = add(0.2);
    expect(loadMu(load, occupied, tm)).toBe(true);
    tm.mus.length = 0; sensor.occupiedMU = occupied; grip.MaxPickCount = 6;
    grip.pick();
    expect(grip.grippedMUs).toEqual([load, occupied]);
  });

  it('breaks exact distance ties by occupiedMU then stable numeric identity, independent of root order', () => {
    const { grip, sensor, tm, add } = cell();
    const first = add(0.2), second = add(-0.2), occupied = add(0.2);
    tm.mus.reverse(); sensor.occupiedMU = occupied; grip.MaxPickCount = 3;
    grip.pick();
    expect(grip.grippedMUs).toEqual([occupied, first, second]);
  });

  it('builds candidates only on the pick edge and reuses the instance scratch list', () => {
    const { grip, add } = cell(false); grip.MaxPickCount = 6; add(0.2);
    const collect = vi.spyOn(grip as unknown as GripSearch, 'collectCandidates');
    const scratch = (grip as unknown as { _pickCandidates: unknown[] })._pickCandidates;
    for (let i = 0; i < 100; i++) grip.fixedUpdate();
    expect(collect).not.toHaveBeenCalled();
    grip.pickObjects = true; grip.fixedUpdate();
    expect(collect).toHaveBeenCalledOnce();
    for (let i = 0; i < 100; i++) grip.fixedUpdate();
    expect(collect).toHaveBeenCalledOnce();
    grip.pickObjects = false; grip.fixedUpdate();
    grip.pickObjects = true; grip.fixedUpdate();
    expect(collect).toHaveBeenCalledTimes(2);
    expect(collect.mock.results.every(result => result.value === scratch)).toBe(true);
    expect(scratch).toEqual([]);
  });

  it('DirectlyGrip still holds every sensor entrant with MaxPickCount = 1', () => {
    const { grip, sensor, add } = cell();
    grip.DirectlyGrip = true; grip.reapplyConfig();
    const first = add(0.1), second = add(0.2);
    sensor.updateAABB(); sensor.checkOverlap([first]);
    sensor.checkOverlap([first, second]);
    expect(grip.MaxPickCount).toBe(1);
    expect(grip.grippedMUs).toEqual([first, second]);
  });
});

async function instanceField() {
  const scene = new Scene(); scene.name = 'Cell';
  const template = new Mesh(new BoxGeometry(0.04, 0.04, 0.04), new MeshBasicMaterial());
  template.name = 'Part'; template.position.x = -3; template.userData.realvirtual = { MU: {} };
  scene.add(template);
  for (let i = 0; i < 6; i++) {
    const source = node(`Source${i}`, { Source: { ThisObjectAsMU: 'Part', AutomaticGeneration: false, GenerateMU: true } });
    source.position.set(0.1 * (i + 1), 1, 0); scene.add(source);
  }
  const gripNode = node('Grip', { Grip: { MaxPickCount: 3, GripRange: 1000, OneBitControl: false } });
  gripNode.position.y = 1; scene.add(gripNode);
  const result = await loadBakedGLB('grip-multi-instance.glb', new Scene(), {
    data: await sceneToGlb(scene), loadKinematicsSidecar: false, expectChunks: false,
  });
  const tm = result.transportManager; tm.update(1 / 60);
  expect(tm.sources.every(source => source.useInstancing)).toBe(true);
  const instances = tm.mus.filter(mu => mu.isInstanced) as InstancedMovingUnit[];
  expect(instances).toHaveLength(6);
  instances.sort((a, b) => a.getWorldPosition(new Vector3()).x - b.getWorldPosition(new Vector3()).x);
  return { tm, grip: tm.grips[0], instances };
}

describe('batch instance promotion', () => {
  it.each([false, true])('promotes only the selected three, continuing after a failed promotion: %s', async fail => {
    const { tm, grip, instances } = await instanceField();
    const unselected = instances.slice(3).map(mu => ({ mu, pos: mu.getWorldPosition(new Vector3()).clone() }));
    const promote = tm.promoteInstancedMU.bind(tm);
    const calls = vi.spyOn(tm, 'promoteInstancedMU').mockImplementation(mu => fail && mu === instances[1] ? null : promote(mu));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    grip.pick();
    expect(calls.mock.calls.map(([mu]) => mu)).toEqual(instances.slice(0, 3));
    expect(grip.grippedMUs).toHaveLength(fail ? 2 : 3);
    expect(tm.mus.filter(mu => mu.isInstanced)).toHaveLength(fail ? 4 : 3);
    for (const { mu, pos } of unselected) {
      expect(tm.mus).toContain(mu); expect(mu.isInstanced).toBe(true);
      expect(mu.markedForRemoval).toBe(false);
      expect(mu.getWorldPosition(new Vector3()).distanceTo(pos)).toBeLessThan(1e-9);
    }
    for (const mu of grip.grippedMUs) { expect(mu.isInstanced).toBe(false); expect(mu.node.parent).toBe(grip.node); }
    if (fail) {
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0][0]).toContain('instanced MU');
      expect(tm.mus).toContain(instances[1]);
    } else expect(warn).not.toHaveBeenCalled();
  });
});
