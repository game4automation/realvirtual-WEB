// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Object3D, Quaternion, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVDropManager, type DropProbeHost } from '../src/core/engine/rv-drop-manager';
import type { DropDetectionConfig } from '../src/core/engine/rv-drop-detection';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { detachMU } from '../src/core/engine/rv-mu-hold';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { ContinuousHandover, SEAT_GLIDE_STEP_M, type InputRec, type SlotRec, type VehicleRec } from '../src/core/fleet/continuous/handover';
import { __resetDropAlertStore, getDropAlertSnapshot } from '../src/core/hmi/drop-alert-store';
import { FORK_TOP_HOME_MM, PALLET_SEAT_M, handlingHeightMm } from '../src/plugins/models/PalletYard/layout';

const DT = 1 / 60;
const CONFIG: DropDetectionConfig = {
  Enabled: true, GraceTime: 0.5, SupportProbeDistance: 50, SupportMode: 'GeometryBelow',
  SupportRecheckInterval: 0.5, DeleteUnsupported: false, DeleteDelay: 1,
};
const NOTHING_BELOW: DropProbeHost = { raycastSurfaceAlong: () => false };
const SETTLE = CONFIG.GraceTime + CONFIG.SupportRecheckInterval + 0.2;
const disposers: Array<() => void> = [];
// AGVStacker.glb ForkAnchor world Y: the generated 88 mm home has a -0.001283336 mm offset.
const FORK_HOME_M = 0.0879987166635692;

function makeWorld() {
  const scene = new Scene();
  const root = new Object3D(), anchor = new Object3D(), slotNode = new Object3D();
  scene.add(root, slotNode);
  root.add(anchor);
  anchor.position.y = FORK_HOME_M + handlingHeightMm(0) / 1000;
  const node = new Object3D();
  node.name = 'Pallet';
  node.position.y = 0.05;
  scene.add(node);
  scene.updateMatrixWorld(true);
  const mu = new RVMovingUnit(node, 'Source', new Vector3(0.05, 0.05, 0.05));
  mu.updateAABB();
  const tm = new RVTransportManager();
  tm.scene = scene;
  tm.mus.push(mu);
  const mgr = new RVDropManager();
  mgr.setTransportHost(tm);
  mgr.setProbeHost(NOTHING_BELOW);
  mgr.register(scene, CONFIG, { dropActive: null, dropCount: null, resetDrops: null });
  tm.dropHook = mgr;
  const vehicle: VehicleRec = {
    id: 'V', root, anchor, carried: null, gliding: false,
    seatTarget: new Vector3(), seatPos: new Vector3(), seatQuat: new Quaternion(),
  };
  const slot: SlotRec = { id: 'P', node: slotNode, mu };
  const inputNode = new Object3D();
  scene.add(inputNode);
  const surface = new RVTransportSurface(inputNode, AABB.fromHalfSize(inputNode, new Vector3(0.5, 0.04, 2)));
  const input: InputRec = { id: 'I', node: inputNode, surfaces: [surface], runSignal: 'Run', wasFree: true, retryArmed: false };
  const backend = new ContinuousHandover(scene, tm, () => 0, null, [], [input], [vehicle], new Map(), [slot], [], PALLET_SEAT_M);
  disposers.push(() => { backend.dispose(); tm.reset(); mgr.dispose(); });
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds / DT); i++) tm.update(DT);
  };
  // Use the real floor-slot pickup, including holdMU on the fork anchor.
  expect(backend.retrieve('P', 'V')).toBe(String(mu.id));
  expect(mu.node.parent).toBe(anchor);
  expect(mu.heldBy).toBe('grip');
  expect(mu.wasCarried).toBe(true);
  backend.tick(); // Finish the real fork-seat glide before setting down.
  run(DT);
  expect(mu.wasCarried).toBe(true);
  return { scene, anchor, mu, mgr, backend, run };
}

beforeEach(() => __resetDropAlertStore());
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); });

describe('drop detection after continuous fleet hand-over', () => {
  it('A: a pallet set down on a floor slot is not reported without geometry below', () => {
    const w = makeWorld();
    expect(w.backend.store('V', 'P')).toBe(true);
    expect(w.backend.slotMU('P')).toBe(w.mu);
    expect(w.backend.carriedMU('V')).toBeNull();
    expect(w.mu.heldBy).toBeNull();
    expect(w.mu.currentSurface).toBeNull();
    expect(w.mu.aabb.min.y).toBeCloseTo(0);
    // Nominal layout gap: (88 + 12) / 1000 - 0.100 = 0 m; library seat gap: -0.000001283336 m.
    expect((FORK_TOP_HOME_MM + handlingHeightMm(0)) / 1000 - PALLET_SEAT_M).toBeCloseTo(0, 12);
    expect(w.mu.aabb.min.y).toBeCloseTo(-0.0000012833364308, 12);
    expect(Math.abs(w.mu.aabb.min.y)).toBeLessThan(SEAT_GLIDE_STEP_M);
    w.run(SETTLE);
    expect(w.mgr.activeDrops).toEqual([]);
    expect(getDropAlertSnapshot().drops).toEqual([]);
    expect(w.mu.wasCarried).toBeUndefined();
  });

  it('B: a grip release in mid-air without fleet set-down is still reported', () => {
    const w = makeWorld();
    w.anchor.position.y = 1;
    w.scene.updateMatrixWorld(true);
    detachMU(w.mu, 'grip', w.scene);
    w.run(SETTLE);
    expect(w.mgr.activeDrops.map(d => d.muKey)).toEqual([`mu:${w.mu.id}`]);
    expect(w.mgr.probeCount).toBeGreaterThan(0);
  });

  it('C: a pickup after set-down records carriage again and a later mid-air release is reported', () => {
    const w = makeWorld();
    expect(w.backend.store('V', 'P')).toBe(true);
    w.run(SETTLE);
    expect(w.mgr.activeDrops).toEqual([]);
    expect(w.mu.wasCarried).toBeUndefined();
    expect(w.backend.retrieve('P', 'V')).toBe(String(w.mu.id));
    expect(w.mu.heldBy).toBe('grip');
    w.anchor.position.y = 1;
    w.scene.updateMatrixWorld(true);
    w.run(DT);
    expect(w.mu.wasCarried).toBe(true);
    detachMU(w.mu, 'grip', w.scene);
    w.run(SETTLE);
    expect(w.mgr.activeDrops.map(d => d.muKey)).toEqual([`mu:${w.mu.id}`]);
  });

  it('E: an elevated fleet set-down preserves carriage and is reported after GraceTime', () => {
    const w = makeWorld();
    // Leave the AABB at the floor pose: store must refresh it after detaching.
    w.anchor.position.y = 1 + PALLET_SEAT_M;
    expect(w.backend.store('V', 'P')).toBe(true);
    expect(w.mu.aabb.min.y).toBeCloseTo(1, 12);
    expect(w.mu.heldBy).toBeNull();
    expect(w.mu.wasCarried).toBe(true);
    w.run(CONFIG.GraceTime / 2);
    expect(w.mgr.activeDrops).toEqual([]);
    w.run(SETTLE);
    expect(w.mgr.activeDrops.map(d => d.muKey)).toEqual([`mu:${w.mu.id}`]);
    expect(getDropAlertSnapshot().drops).toHaveLength(1);
  });

  it('F: a pickup and mid-air release after set-down is reported with no detector tick between', () => {
    const w = makeWorld();
    expect(w.backend.store('V', 'P')).toBe(true);
    expect(w.mu.wasCarried).toBeUndefined();
    expect(w.backend.retrieve('P', 'V')).toBe(String(w.mu.id));
    expect(w.mu.wasCarried).toBe(true);
    w.anchor.position.y = 1 + PALLET_SEAT_M;
    w.scene.updateMatrixWorld(true);
    detachMU(w.mu, 'grip', w.scene);
    expect(w.mu.heldBy).toBeNull();
    w.run(SETTLE);
    expect(w.mgr.activeDrops.map(d => d.muKey)).toEqual([`mu:${w.mu.id}`]);
    expect(getDropAlertSnapshot().drops).toHaveLength(1);
  });

  it('a refused conveyor drop restores the hold and records carriage synchronously', () => {
    const w = makeWorld();
    // Clear history to verify that the rollback hold restores it before any detector tick.
    w.mu.wasCarried = undefined;
    w.backend.placeImpl = () => ({ ok: false, reason: 'test: refused after detach' });
    expect(w.backend.putOnHead('V', 'I')).toBe(false);
    expect(w.backend.counters.rollbacks).toBe(1);
    expect(w.mu.heldBy).toBe('grip');
    expect(w.mu.node.parent).toBe(w.anchor);
    expect(w.backend.carriedMU('V')).toBe(w.mu);
    expect(w.mu.wasCarried).toBe(true);
    w.run(DT);
    expect(w.mu.wasCarried).toBe(true);
    expect(w.mgr.activeDrops).toEqual([]);
  });
});
