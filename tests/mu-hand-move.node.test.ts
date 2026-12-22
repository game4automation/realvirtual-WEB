// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVMovingUnit, type MuHolder } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVSink } from '../src/core/engine/rv-sink';
import { RVGrip } from '../src/core/engine/rv-grip';
import { RVGripTarget } from '../src/core/engine/rv-grip-target';
import { MuHandDrag, moveMUs, muHandReadiness, type MuHandViewer } from '../src/core/engine/rv-hand-move-mu';
import { handMoveReadiness } from '../src/core/engine/rv-hand-move-readiness';
import { deleteMU, heldReason } from '../src/core/engine/rv-mu-manipulation';
import { holdMU, isUserParked } from '../src/core/engine/rv-mu-hold';
import { collectGripCandidates } from '../src/core/engine/rv-grip-candidates';
import { createLocalFlowBackend, trackFlowLedger } from '../src/core/sdk/rv-sdk-flow';
import { ConnectionHoldController, __setConnectionHoldsForTests } from '../src/core/engine/rv-connection-hold';
import { classifiedScene, muOf, palletRow } from './_mu-preplaced-fixture';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import type { RVDrive } from '../src/core/engine/rv-drive';

const cleanup: Array<() => void> = [];
beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['movable.handMove']); __setConnectionHoldsForTests(new ConnectionHoldController()); });
afterEach(() => { for (const off of cleanup.splice(0)) off(); __setConnectionHoldsForTests(null); setRemoteOwnershipActive(false); vi.unstubAllGlobals(); });
function fixture(state = 'running') {
  const scene = new Scene(), tm = new RVTransportManager(); tm.scene = scene;
  const viewer = { transportManager: tm, modes: { activeMode: 'hmi' }, runtime: { state }, simulationKernel: { mode: 'continuous' }, collisionManager: { invalidate: vi.fn() } } satisfies MuHandViewer;
  const add = (x: number, y = 0, z = 0) => {
    const node = new Object3D(); node.position.set(x, y, z); scene.add(node);
    const mu = new RVMovingUnit(node, 'source-clone', new Vector3(0.05, 0.05, 0.05)); tm.mus.push(mu); return mu;
  };
  const beltNode = new Object3D(); beltNode.name = 'Belt'; beltNode.position.set(6, -0.1, 0); scene.add(beltNode);
  const belt = new RVTransportSurface(beltNode, AABB.fromHalfSize(beltNode, new Vector3(2, 0.05, 0.5)));
  belt.TransportDirection.set(1, 0, 0); belt.Radial = false; belt.TextureScale = 1; belt.HeightOffsetOverride = 0;
  belt.reapplyConfig(); belt.initTransport(); belt.drive = { currentSpeed: 500, name: 'belt-drive' } as unknown as RVDrive; tm.surfaces.push(belt);
  return { viewer, tm, scene, add, belt };
}
const free = (x: number, y = 0, z = 0) => ({ free: true, point: new Vector3(x, y, z) });

describe('MU hand mover — gate #6/#7 state transitions', () => {
  it.each(['running', 'paused'])('free drop in %s parks, re-grabs, and hands over to a conveyor', state => {
    const f = fixture(state), mu = f.add(0);
    mu.everOnSurface = true; mu.onLayoutObject = true; mu.offSurfaceTime = 3; mu.vanishElapsed = 0.4;
    mu.currentSurface = f.belt; mu.lastSurface = f.belt; mu.settleSpeed = 2; mu.settleSurface = f.belt;
    const flow = createLocalFlowBackend(); cleanup.push(trackFlowLedger(flow)); flow.accept({ id: mu.id, type: '' }); flow.park(mu.id);
    const targetNode = new Object3D(); f.scene.add(targetNode);
    const target = new RVGripTarget(targetNode); targetNode.attach(mu.node); target.setOccupied(mu); f.tm.gripTargets.push(target);
    const drag = new MuHandDrag(f.viewer).attach([mu.node]);
    expect(target.occupiedBy).toBe(mu); // reserved until a successful commit
    const result = drag.commit(free(3, 1, 2));
    expect(result[0].position).toEqual([3, 1, 2]); expect(result[0].surface).toBeNull();
    expect(isUserParked(mu)).toBe(true); expect(mu.heldBy).toBe('user'); expect(target.occupiedBy).toBeNull();
    expect(mu.node.parent).toBe(f.scene); expect(mu.currentSurface).toBeNull(); expect(mu.lastSurface).toBeNull();
    expect(mu.settleSpeed).toBe(0); expect(mu.settleSurface).toBeNull(); expect(mu.offSurfaceTime).toBeUndefined(); expect(mu.vanishElapsed).toBeUndefined();
    expect(mu.everOnSurface).toBeUndefined(); expect(flow.held).toHaveLength(0); expect(flow.isParked(mu.id)).toBe(false);
    expect(f.viewer.collisionManager.invalidate).toHaveBeenCalled();
    const second = new MuHandDrag(f.viewer).attach([mu.node]); second.preview(free(4, 2, 2)); second.cancel();
    expect(mu.node.getWorldPosition(new Vector3()).toArray()).toEqual([3, 1, 2]); expect(isUserParked(mu)).toBe(true);
    moveMUs(f.viewer, [mu], { point: new Vector3(6, 0, 0), surface: f.belt });
    expect(mu.heldBy).toBeNull(); expect(isUserParked(mu)).toBe(false);
    mu.updateAABB(); expect(mu.aabb.min.y).toBeCloseTo(-0.05, 7); expect(mu.aabb.center.x).toBeCloseTo(6, 7);
    if (state === 'running') { f.tm.update(1 / 60); expect(mu.node.getWorldPosition(new Vector3()).x).toBeGreaterThan(6); }
  });
  it.each([['running', 1], ['paused', 1], ['running', 3], ['paused', 3]] as const)('hands parked carriers to real grippers (%s, MaxPickCount=%i), retaining active drag ownership', (state, count) => {
    const f = fixture(state), mus = Array.from({ length: count }, (_, i) => f.add(i * 0.2));
    moveMUs(f.viewer, mus, free(0, 1));
    const gripNode = new Object3D(); gripNode.position.set(0, 1, 0); f.scene.add(gripNode);
    const grip = new RVGrip(gripNode); grip.GripRange = 1000; grip.MaxPickCount = count; grip.allMUs = () => f.tm.mus;
    grip.pick();
    for (const mu of mus) { expect(mu.heldBy).toBe('grip'); expect(mu.node.parent).toBe(gripNode); expect(isUserParked(mu)).toBe(false); }
    const fresh = f.add(0, 1); const drag = new MuHandDrag(f.viewer).attach([fresh.node]);
    expect(collectGripCandidates([fresh], null, 1, () => 0, [])).toEqual([]);
    grip.pick(); expect(fresh.heldBy).toBe('user'); drag.cancel();
  });
  it.each(['grip', 'zone', 'connection', 'pusher', 'user'] as MuHolder[])('refuses the entire group when %s holds any member', holder => {
    const f = fixture(), a = f.add(0), b = f.add(1);
    holdMU(b, f.scene, holder);
    const invalidations = f.viewer.collisionManager.invalidate.mock.calls.length;
    expect(() => new MuHandDrag(f.viewer).attach([a.node, b.node])).toThrow();
    expect(a.heldBy).toBeNull(); expect(a.node.position.toArray()).toEqual([0, 0, 0]); expect(b.heldBy).toBe(holder);
    expect(f.viewer.collisionManager.invalidate.mock.calls).toHaveLength(invalidations);
  });
  it.each(['rapier', 'box2d'] as const)('refuses a group containing a %s-owned MU before taking a hold', owner => {
    const f = fixture(), a = f.add(0), b = f.add(1); b.owner = owner;
    expect(() => moveMUs(f.viewer, [a, b], free(3))).toThrow(/simulated by physics/);
    expect(a.heldBy).toBeNull(); expect(b.heldBy).toBeNull(); expect([a.node.position.x, b.node.position.x]).toEqual([0, 1]);
  });
  it.each(['running', 'paused'])('refreshes old/new sensor feedback at free commit in %s', state => {
    const f = fixture(state), mu = f.add(0), values = [false, false];
    const sensors = [0, 3].map((x, i) => {
      const node = new Object3D(); node.position.x = x; f.scene.add(node);
      const sensor = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(0.1, 0.2, 0.2)));
      sensor.UseRaycast = false; sensor.onChanged = value => { values[i] = value; }; return sensor;
    });
    f.tm.sensors.push(...sensors); f.tm.refreshDetection(); expect(values).toEqual([true, false]);
    moveMUs(f.viewer, [mu], free(3)); expect(values).toEqual([false, true]); expect(sensors[1].occupiedMU).toBe(mu);
  });
  it('parked source clones survive a sink and end-of-line timers until conveyor hand-over', () => {
    const f = fixture(), mu = f.add(0);
    const node = new Object3D(); f.scene.add(node);
    f.tm.sinks.push(new RVSink(node, AABB.fromHalfSize(node, new Vector3(1, 1, 1))));
    f.tm.vanishMUsAtEndOfLine = true; f.tm.spawnVanishEffects = false;
    mu.everOnSurface = true; mu.onLayoutObject = true; mu.offSurfaceTime = 10;
    moveMUs(f.viewer, [mu], free(0));
    for (let i = 0; i < 240; i++) f.tm.update(1 / 60);
    expect(f.tm.hasMU(mu)).toBe(true); expect(mu.markedForRemoval).toBe(false); expect(f.tm.totalConsumed).toBe(0);
    expect(mu.node.position.toArray()).toEqual([0, 0, 0]);
    node.position.x = 6;
    moveMUs(f.viewer, [mu], { point: new Vector3(6, 0, 0), surface: f.belt }); f.tm.update(1 / 60);
    expect(f.tm.hasMU(mu)).toBe(false); expect(f.tm.totalConsumed).toBe(1);
  });
  it('end-of-line disappearance resumes after a parked clone is put on a layout conveyor', () => {
    const f = fixture(), mu = f.add(0);
    f.belt.node.userData._layoutObject = true; f.tm.vanishMUsAtEndOfLine = true; f.tm.spawnVanishEffects = false;
    moveMUs(f.viewer, [mu], free(10, 1));
    for (let i = 0; i < 180; i++) f.tm.update(1 / 60);
    expect(f.tm.hasMU(mu)).toBe(true);
    moveMUs(f.viewer, [mu], { point: new Vector3(7.95, 0, 0), surface: f.belt });
    for (let i = 0; i < 480; i++) f.tm.update(1 / 60);
    expect(f.tm.hasMU(mu)).toBe(false); expect(mu.markedForRemoval).toBe(true);
  });
});

describe('MU hand mover — gate #8 atomic groups', () => {
  it.each(['commit', 'cancel'])('detection observes the whole group exactly once on %s', outcome => {
    const f = fixture(), a = f.add(0), b = f.add(1), seen: number[][] = [];
    const refresh = f.tm.refreshDetection.bind(f.tm);
    vi.spyOn(f.tm, 'refreshDetection').mockImplementation(() => { seen.push([a.node.position.x, b.node.position.x]); refresh(); });
    const drag = new MuHandDrag(f.viewer).attach([a.node, b.node]); drag.preview(free(3));
    expect(seen).toEqual([]);
    if (outcome === 'commit') drag.commit(free(3)); else drag.cancel();
    expect(seen).toEqual([outcome === 'commit' ? [3, 4] : [0, 1]]);
  });
  it('refreshes frozen MU descendants at preview, free commit and rollback', () => {
    const f = fixture(), mu = f.add(0), child = new Object3D(); child.position.x = 0.1; mu.node.add(child);
    f.scene.updateMatrixWorld(true); child.matrixAutoUpdate = false; child.matrixWorldAutoUpdate = false;
    const drag = new MuHandDrag(f.viewer).attach([mu.node]); drag.preview(free(3));
    expect(child.getWorldPosition(new Vector3()).x).toBeCloseTo(3.1, 8); drag.cancel();
    expect(child.getWorldPosition(new Vector3()).x).toBeCloseTo(0.1, 8);
    moveMUs(f.viewer, [mu], free(4)); expect(child.getWorldPosition(new Vector3()).x).toBeCloseTo(4.1, 8);
  });
  it.each([false, true])('conveyor group commit is atomic, including a second-member surface refusal (%s)', refused => {
    const f = fixture(), a = f.add(0), b = f.add(1), drag = new MuHandDrag(f.viewer).attach([a.node, b.node]);
    const drop = { point: new Vector3(refused ? 7.5 : 6, 0, 0), surface: f.belt };
    if (refused) {
      expect(() => drag.commit(drop)).toThrow(/not on the given/);
      expect([a.node.position.x, b.node.position.x]).toEqual([0, 1]); expect([a.heldBy, b.heldBy]).toEqual([null, null]);
    } else {
      const poses = drag.commit(drop); expect(poses.map(pose => pose.position[0])).toEqual([6, 7]);
      expect(poses.map(pose => pose.surface)).toEqual(['Belt', 'Belt']); expect([a.heldBy, b.heldBy]).toEqual([null, null]);
    }
  });
  it.each([[false, 1], [false, 2], [true, 1], [true, 2]] as const)('rolls back committed and uncommitted members when finishHandPlacement throws (free=%s, member=%i)', (freeDrop, failingIndex) => {
    const f = fixture(), mus = [f.add(0), f.add(0.3), f.add(0.6)];
    const targets = mus.map((mu, i) => {
      const node = new Object3D(); node.position.set(i * 0.3, 0, 0); node.rotation.y = i * 0.2; f.scene.add(node);
      const target = new RVGripTarget(node); node.attach(mu.node); target.setOccupied(mu); f.tm.gripTargets.push(target);
      mu.currentSurface = f.belt; mu.destinationParent = node; mu.settleSpeed = 2; mu.settleSurface = f.belt;
      mu.blocked = true; mu.blockedBy = 42; mu.vanishElapsed = 0.25; return target;
    });
    const starts = mus.map(mu => ({ parent: mu.node.parent, position: mu.node.position.clone(), quaternion: mu.node.quaternion.clone(), scale: mu.node.scale.clone() }));
    const drag = new MuHandDrag(f.viewer).attach(mus.map(mu => mu.node));
    const reindex = f.tm.reindexMU.bind(f.tm), seen: number[][] = [];
    const reindexSpy = vi.spyOn(f.tm, 'reindexMU');
    reindexSpy.mockImplementation(mu => {
      if (mu === mus[failingIndex]) { reindexSpy.mockImplementation(reindex); throw new Error('Injected commit failure'); }
      reindex(mu);
    });
    const refresh = f.tm.refreshDetection.bind(f.tm);
    vi.spyOn(f.tm, 'refreshDetection').mockImplementation(() => { seen.push(mus.map(mu => mu.node.getWorldPosition(new Vector3()).x)); refresh(); });
    expect(() => drag.commit({ point: new Vector3(6, 1, 0), free: freeDrop, surface: freeDrop ? null : f.belt })).toThrow('Injected commit failure');
    mus.forEach((mu, i) => {
      expect(mu.node.parent).toBe(starts[i].parent); expect(mu.node.position.equals(starts[i].position)).toBe(true);
      expect(mu.node.quaternion.angleTo(starts[i].quaternion)).toBeLessThan(1e-7); expect(mu.node.scale.equals(starts[i].scale)).toBe(true);
      expect(mu.heldBy).toBeNull(); expect(isUserParked(mu)).toBe(false); expect(mu.currentSurface).toBe(f.belt);
      expect(targets[i].occupiedBy).toBe(mu); expect(mu.destinationParent).toBe(targets[i].node);
      expect(mu.settleSpeed).toBe(2); expect(mu.settleSurface).toBe(f.belt); expect(mu.blocked).toBe(true);
      expect(mu.blockedBy).toBe(42); expect(mu.vanishElapsed).toBe(0.25);
    });
    expect(seen).toHaveLength(1); seen[0].forEach((x, i) => expect(x).toBeCloseTo(i * 0.3, 7));
    expect(drag.active).toBe(false);
  });


  // LOP #655: a member k>0 that throws must not leave member 0 without its connection hold,
  // flow-ledger booking or grow/dissolve effect - finishHandPlacement released them for member 0.
  it.each([false, true])('rollback restores connection holds, flow ledgers and effects of committed members (free=%s)', freeDrop => {
    const f = fixture(), mus = [f.add(0), f.add(0.3), f.add(0.6)];
    const drive = { name: 'belt-drive', jogForward: true, jogBackward: false, isRunning: true, currentSpeed: 500,
      stop: vi.fn(), startMove: vi.fn() };
    f.belt.drive = drive as unknown as RVDrive; f.belt.Accumulate = false;
    const holds = new ConnectionHoldController(); __setConnectionHoldsForTests(holds);
    const other = createLocalFlowBackend(); cleanup.push(trackFlowLedger(other)); other.accept({ id: 999, type: '' });
    const flow = createLocalFlowBackend(); cleanup.push(trackFlowLedger(flow));
    const effects = mus.map(mu => {
      mu.currentSurface = f.belt;
      expect(holds.hold(mu.id, f.tm)).toBe('belt-stop');
      flow.accept({ id: mu.id, type: '' }); flow.park(mu.id);
      const grow = { dispose: vi.fn() }, dissolve = { dispose: vi.fn() };
      mu.grow = grow as unknown as RVMovingUnit['grow']; mu.dissolve = dissolve as unknown as RVMovingUnit['dissolve'];
      return { grow, dissolve };
    });
    drive.jogForward = false; drive.isRunning = false; drive.currentSpeed = 0;
    expect(drive.stop).toHaveBeenCalledTimes(1);
    const ledgerOrder = flow.held.map(m => m.id);
    const drag = new MuHandDrag(f.viewer).attach(mus.map(mu => mu.node));
    const reindex = f.tm.reindexMU.bind(f.tm);
    const reindexSpy = vi.spyOn(f.tm, 'reindexMU');
    reindexSpy.mockImplementation(mu => {
      if (mu === mus[1]) { reindexSpy.mockImplementation(reindex); throw new Error('Injected commit failure'); }
      reindex(mu);
    });
    expect(() => drag.commit({ point: new Vector3(6, 1, 0), free: freeDrop, surface: freeDrop ? null : f.belt })).toThrow('Injected commit failure');
    mus.forEach((mu, i) => {
      expect(holds.holdKind(mu.id)).toBe('belt-stop');
      expect(flow.isParked(mu.id)).toBe(true);
      expect(mu.grow).toBe(effects[i].grow); expect(mu.dissolve).toBe(effects[i].dissolve);
      expect(effects[i].grow.dispose).not.toHaveBeenCalled(); expect(effects[i].dissolve.dispose).not.toHaveBeenCalled();
    });
    expect(flow.held.map(m => m.id)).toEqual(ledgerOrder); expect(other.held.map(m => m.id)).toEqual([999]);
    expect(holds.heldCount).toBe(3);
    // The belt stays stopped: no restart survives the rollback, and the saved jog state is the original one.
    expect(drive.jogForward).toBe(false); expect(drive.jogBackward).toBe(false);
    expect(drive.stop.mock.calls.length).toBeGreaterThanOrEqual(drive.startMove.mock.calls.length + 1);
    for (const mu of mus) holds.release(mu.id);
    expect(drive.jogForward).toBe(true); expect(holds.heldCount).toBe(0);
  });
  it('a successful group commit still releases holds and ledgers and disposes effects', () => {
    const f = fixture(), mus = [f.add(0), f.add(0.3)];
    const drive = { name: 'belt-drive', jogForward: true, jogBackward: false, isRunning: true, currentSpeed: 500,
      stop: vi.fn(), startMove: vi.fn() };
    f.belt.drive = drive as unknown as RVDrive; f.belt.Accumulate = false;
    const holds = new ConnectionHoldController(); __setConnectionHoldsForTests(holds);
    const flow = createLocalFlowBackend(); cleanup.push(trackFlowLedger(flow));
    const effects = mus.map(mu => {
      mu.currentSurface = f.belt; holds.hold(mu.id, f.tm); flow.accept({ id: mu.id, type: '' }); flow.park(mu.id);
      const grow = { dispose: vi.fn() }; mu.grow = grow as unknown as RVMovingUnit['grow']; return grow;
    });
    moveMUs(f.viewer, mus, free(3, 1));
    expect(holds.heldCount).toBe(0); expect(flow.held).toHaveLength(0); expect(drive.jogForward).toBe(true);
    mus.forEach((mu, i) => { expect(mu.grow).toBeNull(); expect(effects[i].dispose).toHaveBeenCalledTimes(1); });
  });
  it('deduplicates carrier/load addresses and ignores group start poses at a rigid final swap', () => {
    const row = palletRow(2, 1), { tm } = classifiedScene(row.root); tm.activatePreplaced();
    const viewer = { transportManager: tm, modes: { activeMode: 'hmi' }, runtime: { state: 'paused' } };
    const a = muOf(tm, row.pallets[0]), b = muOf(tm, row.pallets[1]);
    const drag = new MuHandDrag(viewer).attach([a.node, a.loadedMus[0].node, b.node, a.node]);
    expect(drag.targets).toHaveLength(2);
    const result = drag.commit({ ...free(1), yawDeltaDeg: 180 });
    expect(result.map(pose => pose.id)).toEqual([a.id, b.id]);
    expect(result[0].position[0]).toBeCloseTo(1, 7); expect(result[1].position[0]).toBeCloseTo(0, 7);
    expect(a.loadedMus[0].loadedOn).toBe(a); expect(a.loadedMus[0].node.parent).toBe(a.node);
    expect(a.snapshot!.position.toArray()).toEqual([0, 0, 0]); expect(b.snapshot!.position.toArray()).toEqual([1, 0, 0]);
    tm.reset();
    expect(a.node.getWorldPosition(new Vector3()).x).toBeCloseTo(0, 7); expect(b.node.getWorldPosition(new Vector3()).x).toBeCloseTo(1, 7);
    expect(isUserParked(a)).toBe(false); expect(isUserParked(b)).toBe(false);
  });
  it.each(['refusal', 'cancel'])('rolls back every pose, hold, parent and GripTarget after %s', outcome => {
    const f = fixture(), a = f.add(0), b = f.add(1), other = f.add(4);
    const targetNode = new Object3D(); targetNode.position.x = 0.3; targetNode.rotation.y = 0.5; f.scene.add(targetNode);
    const target = new RVGripTarget(targetNode); targetNode.attach(a.node); target.setOccupied(a); f.tm.gripTargets.push(target);
    const start = a.node.position.clone(), q = a.node.quaternion.clone(); a.currentSurface = f.belt;
    const drag = new MuHandDrag(f.viewer).attach([a.node, b.node]); drag.preview(free(2, 1));
    if (outcome === 'cancel') drag.cancel();
    else expect(() => drag.commit(free(3))).toThrow(/occupied/); // SECOND member would land on `other`
    expect(a.node.parent).toBe(targetNode); expect(a.node.position.equals(start)).toBe(true); expect(a.node.quaternion.equals(q)).toBe(true);
    expect(a.currentSurface).toBe(f.belt); expect(a.heldBy).toBeNull(); expect(target.occupiedBy).toBe(a);
    expect(b.node.position.toArray()).toEqual([1, 0, 0]); expect(b.heldBy).toBeNull(); expect(other.node.position.x).toBe(4);
  });
  it('checks passive loads against outsiders at the end pose', () => {
    const row = palletRow(1, 1), { tm, scene } = classifiedScene(row.root); tm.activatePreplaced();
    const a = muOf(tm, row.pallets[0]);
    const node = new Object3D(); node.position.set(3, 0.14, 0); scene.add(node);
    const blocker = new RVMovingUnit(node, 'src', new Vector3(0.02, 0.02, 0.02)); tm.mus.push(blocker);
    const viewer = { transportManager: tm, modes: { activeMode: 'hmi' }, runtime: { state: 'paused' } };
    expect(() => moveMUs(viewer, [a], free(3))).toThrow(/occupied/); expect(a.node.getWorldPosition(new Vector3()).x).toBe(0);
  });
  it('checks stale overlap again at commit and restores the full group', () => {
    const f = fixture(), a = f.add(0), b = f.add(1), blocker = f.add(10);
    const drag = new MuHandDrag(f.viewer).attach([a.node, b.node]); expect(drag.preview(free(3)).ok).toBe(true);
    blocker.node.position.x = 4;
    expect(() => drag.commit(free(3))).toThrow(/occupied/);
    expect([a.node.position.x, b.node.position.x]).toEqual([0, 1]); expect([a.heldBy, b.heldBy]).toEqual([null, null]);
  });
  it.each(['editor', 'stopped', 'gate', 'remote', 'physics', 'gone'])('aborts and rolls back on %s', why => {
    const f = fixture(), a = f.add(0), b = f.add(1), drag = new MuHandDrag(f.viewer).attach([a.node, b.node]); drag.preview(free(3));
    if (why === 'editor') f.viewer.modes.activeMode = 'editor';
    if (why === 'stopped') f.viewer.runtime.state = 'stopped';
    if (why === 'gate') vi.stubGlobal('__RV_RELEASED_GATES__', []);
    if (why === 'remote') setRemoteOwnershipActive(true);
    if (why === 'physics') b.owner = 'rapier';
    if (why === 'gone') b.markedForRemoval = true;
    expect(drag.validate()).toBe(false); expect(a.node.position.x).toBe(0); expect(a.heldBy).toBeNull();
  });
  it('uses exactly the shared mode/gate readiness, including ungated Commissioning and excluding editor', () => {
    const f = fixture(); vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(muHandReadiness(f.viewer)).toEqual(handMoveReadiness(f.viewer)); expect(muHandReadiness(f.viewer)?.code).toBe('unavailable');
    f.viewer.modes.activeMode = 'commissioning'; expect(muHandReadiness(f.viewer)).toBeNull();
    f.viewer.modes.activeMode = 'editor'; expect(muHandReadiness(f.viewer)?.code).toBe('movable-mode');
    f.viewer.modes.activeMode = 'hmi'; vi.stubGlobal('__RV_RELEASED_GATES__', ['movable.handMove']);
    f.viewer.runtime.state = 'stopped'; expect(muHandReadiness(f.viewer)?.code).toBe('movable-mode');
  });
});


describe('parked MU deletion uses the hold kernel', () => {
  it.each(['running', 'paused'])('detaches and deletes a parked user hold in %s', state => {
    const f = fixture(state), mu = f.add(0);
    moveMUs(f.viewer, [mu], free(3, 2));
    expect(isUserParked(mu)).toBe(true);
    const result = deleteMU(f.tm, mu);
    expect(result.ok).toBe(true); expect(f.tm.hasMU(mu)).toBe(false);
    expect(mu.heldBy).toBeNull(); expect(mu.node.parent).toBeNull(); expect(isUserParked(mu)).toBe(false);
  });
  // Delete rule unchanged from main (decision 2026-11-30): only an ACTIVE user drag refuses.
  it('refuses an active user drag without mutation', () => {
    const f = fixture(), mu = f.add(0); holdMU(mu, f.scene, 'user');
    expect(deleteMU(f.tm, mu)).toEqual({ ok: false, reason: heldReason('user') });
    expect(f.tm.hasMU(mu)).toBe(true); expect(mu.heldBy).toBe('user'); expect(mu.node.parent).toBe(f.scene);
  });
  it.each(['grip', 'zone', 'connection', 'pusher'] as MuHolder[])('deletes a %s-held MU as before Phase C', owner => {
    const f = fixture(), mu = f.add(0); holdMU(mu, f.scene, owner);
    expect(deleteMU(f.tm, mu).ok).toBe(true); expect(f.tm.hasMU(mu)).toBe(false);
  });
});
