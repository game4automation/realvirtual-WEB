// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Plan-2369 §9.1. Synthetic geometry, real transport/hold/reset/refresh paths.
 *  Home entry x = .99, box length 20 mm, normal MU length 200 mm, belt MinGap 0.
 *  T1 deliberately supplies no new Zone fields, so it also runs on origin/main.
 *  T13 additionally relies on the unchanged zone-single-release.test.ts suite.
 */
import { SimulationController } from '../src/core/viewer/rv-viewer-simulation';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { RVZone, CONTACT_TOL_M } from '../src/core/engine/rv-zone';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVMovingUnit, type InstancedMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { applySchema, type ComponentContext } from '../src/core/engine/rv-component-registry';
import { zoneRuleWarnings } from '../src/core/engine/rv-extras-validator';
import { RVViewer } from '../src/core/rv-viewer';

const DT = 1 / 60;
const FACE = .99;
const LOWER = -.015;
const OCC = 'Signals/Occupied';
const ENABLE = 'Signals/Enable';

afterEach(() => vi.restoreAllMocks());

function surface(speed = 500, node = new Object3D()) {
  const belt = new RVTransportSurface(node, AABB.fromHalfSize(node, new Vector3(3, .1, .5)));
  belt.TransportDirection.set(1, 0, 0);
  belt.Radial = false;
  belt.TextureScale = 1;
  belt.HeightOffsetOverride = 0;
  belt.Accumulate = true;
  belt.MinGap = 0;
  belt.reapplyConfig();
  belt.initTransport();
  const drive = { currentSpeed: speed, name: 'belt' };
  belt.drive = drive as unknown as RVTransportSurface['drive'];
  return { belt, drive };
}

function rig(speed = 500) {
  const manager = new RVTransportManager();
  const scene = new Scene();
  manager.scene = scene;
  const { belt, drive } = surface(speed);
  scene.add(belt.node);
  manager.surfaces.push(belt);
  const store = new SignalStore();
  store.register('occupied', OCC, false);
  store.register('enable', ENABLE, true);
  return { manager, scene, belt, drive, store };
}
type Rig = ReturnType<typeof rig>;

function initZone(r: Rig, node: Object3D, fields: Record<string, unknown>): RVZone {
  const zone = new RVZone(node);
  applySchema(zone as unknown as Record<string, unknown>, RVZone.schema, fields);
  zone.init({ transportManager: r.manager, signalStore: r.store } as unknown as ComponentContext);
  return zone;
}

function stopper(r: Rig, fields: Record<string, unknown> = { DetectMode: 'AtStop' }) {
  const axis = new Object3D();
  axis.name = 'Stopper';
  axis.position.x = 1;
  r.scene.add(axis);
  const zone = initZone(r, axis, {
    Size: { x: 20, y: 20, z: 300 }, Center: { x: 0, y: -50, z: 0 },
    Block: true, Detect: true, SingleRelease: true, ...fields,
  });
  return { zone, axis };
}

function mu(r: Rig, lead = FACE, length = .2, z = 0, name = 'MU'): RVMovingUnit {
  const node = new Object3D();
  node.name = name;
  node.position.set(lead - length / 2, 0, z);
  r.scene.add(node);
  const part = new RVMovingUnit(node, 'test', new Vector3(length / 2, .05, .05));
  r.manager.mus.push(part);
  return part;
}

function pose(part: RVMovingUnit, lead: number, z = 0): void {
  part.node.position.set(lead - part.aabb.halfSize.x, 0, z);
  part.updateAABB();
}

function run(r: Rig, ticks = 1): void {
  for (let i = 0; i < ticks; i++) r.manager.update(DT);
}

function expectAtFace(part: RVMovingUnit): void {
  // sweptClamp deliberately leaves a 0.1 mm contact gap.
  expect(Math.abs(part.aabb.max.x - FACE)).toBeLessThan(.0002);
}

/** Detection without transport, for exact geometric window boundaries. */
function detect(r: Rig, zone: RVZone): boolean {
  zone.updateBounds();
  zone.updateActivation();
  zone.evaluateDetect(r.manager);
  return zone.occupied;
}

/** Same production viewer reset entry as mu-preplaced-reset.test.ts. */
function resetViaViewer(r: Rig, drives: { reset(): void }[] = []): void {
  const host = {
    _structuralEditHolds: () => false,
    _runSimulationResetPhases: RVViewer.prototype['_runSimulationResetPhases'],
    _simTime: 0, drives,
    chainManager: { resetAll() {} }, ribbonManager: { resetAll() {} },
    blockageWatch: { reset() {} }, transportManager: r.manager,
    logicEngine: null, logicRunState: 'active', _kernel: null,
    statisticsManager: { resetAll() {} }, signalReapply: { reapplyAll() {} },
    emit() {}, scene: r.scene,
  };
  Object.assign(host, { _simulationController: new SimulationController(host as unknown as RVViewer) });
  const reset = RVViewer.prototype.resetSimulation as unknown as (this: typeof host) => void;
  reset.call(host);
}

function preplaced(r: Rig): RVMovingUnit {
  const part = mu(r);
  r.manager.mus.pop();
  part.preplaced = true;
  part.snapshot = {
    parent: r.scene, position: part.node.position.clone(), quaternion: part.node.quaternion.clone(),
    scale: part.node.scale.clone(), visible: true,
  };
  r.manager.registerPreplaced(part, r.scene);
  r.manager.activatePreplaced();
  return part;
}

describe('Zone DetectMode AtStop — plan-2369', () => {
  it.each([false, true])('T1: absent new fields retain the geometric Overlap trace (SingleRelease %s)', singleRelease => {
    const r = rig();
    const { zone, axis } = stopper(r, { SingleRelease: singleRelease, SignalOccupied: OCC });
    const part = mu(r, .5);
    const actual: boolean[] = [];
    const geometric: boolean[] = [];
    const sample = () => {
      actual.push(zone.occupied);
      expect(r.store.getBoolByPath(OCC)).toBe(zone.occupied);
      const a = part.aabb, t = CONTACT_TOL_M;
      const overlaps = (b: RVZone['bounds']) => a.min.x <= b.max.x + t && a.max.x >= b.min.x - t
        && a.min.y <= b.max.y + t && a.max.y >= b.min.y - t
        && a.min.z <= b.max.z + t && a.max.z >= b.min.z - t;
      // Existing SingleRelease adds the home-box union while lowered.
      geometric.push(overlaps(zone.bounds) || (zone.singleReleaseReleased && overlaps(zone.homeBounds)));
    };
    run(r); sample();                 // approaching
    run(r, 120); sample();            // queued at face
    axis.position.y = LOWER;
    run(r); sample();                 // lowered clear of MU
    run(r, 5); sample();              // departing over lowered stopper
    axis.position.y = 0;
    run(r); sample();                 // raised under departing MU
    run(r, 60); sample();             // MU clear
    expect(actual).toEqual(singleRelease
      ? [false, true, true, true, true, false]
      : [false, true, false, false, true, false]);
    expect(actual).toEqual(geometric);
  });

  it('T2: arrival switches at the entry tolerance and remains detected in the queue', () => {
    const r = rig();
    const { zone } = stopper(r);
    const part = mu(r, FACE - .0011);
    expect(detect(r, zone)).toBe(false);
    pose(part, FACE - .0009);
    expect(detect(r, zone)).toBe(true);
    run(r, 120);
    expectAtFace(part);
    expect(zone.occupied).toBe(true);
  });

  it('T3/T4: departure leaves the window before the MU clears home; raising stays false', () => {
    const r = rig();
    const { zone, axis } = stopper(r, { DetectMode: 'AtStop', SignalOccupied: OCC });
    const part = mu(r);
    run(r);
    axis.position.y = LOWER;
    const trace: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      run(r);
      trace.push(zone.occupied);
      expect(zone.occupied).toBe(part.aabb.max.x - FACE <= .02);
      expect(r.store.getBoolByPath(OCC)).toBe(zone.occupied);
    }
    expect(trace.slice(0, 3)).toEqual([true, true, false]);
    expect(part.aabb.min.x).toBeLessThan(zone.homeBounds.max.x);
    axis.position.y = 0;
    run(r);
    expect(zone.occupied).toBe(false);
  });

  it('T5/T13: touching queued MUs have a false interval; only the token leaves', () => {
    const r = rig();
    const { zone, axis } = stopper(r);
    const a = mu(r, FACE, .2, 0, 'A');
    const b = mu(r, FACE - .2, .2, 0, 'B');
    run(r, 10);
    axis.position.y = LOWER;
    run(r);
    expect(zone.singleReleaseToken).toBe(a);
    const states: boolean[] = [zone.occupied];
    for (let i = 0; i < 90; i++) { run(r); states.push(zone.occupied); }
    expect(states[0]).toBe(true);
    expect(states).toContain(false);
    expect(states.at(-1)).toBe(true);
    expectAtFace(b);
    expect(a.aabb.min.x).toBeGreaterThan(1.01);
    expect(zone.singleReleaseToken).toBe(a);
  });

  it.each([5, 50])('T6/T17: a %i mm window also works beyond the 20 mm box', window => {
    const r = rig(0);
    const { zone } = stopper(r, { DetectMode: 'AtStop', DetectWindow: window });
    const part = mu(r, FACE + window * .001 - .0001);
    expect(detect(r, zone)).toBe(true);
    pose(part, FACE + window * .001 + .0001);
    expect(detect(r, zone)).toBe(false);
  });

  it('T7: a Hold zone hides the MU; its actual release tick detects it', () => {
    const r = rig(0);
    const lift = new Object3D();
    lift.position.x = FACE - .1;
    r.scene.add(lift);
    const hold = initZone(r, lift, {
      Hold: true, Detect: false, Size: { x: 250, y: 140, z: 200 },
      Activation: 'Signal', ActivationSignal: ENABLE,
    });
    const { zone } = stopper(r);
    const part = mu(r);
    run(r);
    expect(hold.held).toContain(part);
    expect(part.heldBy).toBe('zone');
    expect(zone.occupied).toBe(false);
    r.store.setByPath(ENABLE, false);
    run(r);
    expect(part.heldBy).toBeNull();
    expect(zone.occupied).toBe(true);
  });

  it('T8: negative → zero → negative speed retains the +X entry face, also after reset', () => {
    const r = rig(-500);
    const { zone } = stopper(r);
    const part = mu(r, 1.21); // min.x = 1.01, the entry face for -X
    for (const speed of [-500, 0, -500]) {
      r.drive.currentSpeed = speed;
      zone.beginTick(r.manager);
      expect(detect(r, zone)).toBe(true);
      expect(part.currentSurface).toBeNull(); // direction is zone-based
    }
    zone.reset();
    r.drive.currentSpeed = 0;
    expect(detect(r, zone)).toBe(true);
  });

  it('T8b: missing surface returns false and warns once, including across reset', () => {
    const r = rig(0);
    r.manager.surfaces.length = 0;
    const { zone } = stopper(r);
    mu(r);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => { detect(r, zone); detect(r, zone); }).not.toThrow();
    zone.reset();
    expect(detect(r, zone)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('AtStop');
  });

  it('T8c: the sign follows reverse motion while inactive and Detect is off', () => {
    const r = rig(500);
    const { zone } = stopper(r, { DetectMode: 'AtStop', Activation: 'Signal', ActivationSignal: ENABLE });
    mu(r, 1.21);
    zone.beginTick(r.manager);
    expect(detect(r, zone)).toBe(false);
    r.store.setByPath(ENABLE, false);
    zone.Detect = false;
    r.drive.currentSpeed = -500;
    zone.beginTick(r.manager);
    expect(detect(r, zone)).toBe(false);
    r.drive.currentSpeed = 0;
    zone.beginTick(r.manager);
    zone.Detect = true;
    r.store.setByPath(ENABLE, true);
    zone.beginTick(r.manager);
    expect(detect(r, zone)).toBe(true);
  });

  it('T8d: penetrating surfaces count; greatest max.y wins; entirely-above surfaces do not', () => {
    const r = rig(0);
    const { zone } = stopper(r);
    const part = mu(r);
    expect(detect(r, zone)).toBe(true); // belt max.y=.1 penetrates home max.y=-.04
    const upper = surface(0).belt;
    upper.TransportDirection.set(0, 0, 1);
    upper.reapplyConfig();
    upper.node.position.y = .02; // min.y=-.08 still below home.max.y
    upper.updateAABB();
    r.manager.surfaces.push(upper);
    expect(detect(r, zone)).toBe(false); // its +Z direction wins, same MU pose
    part.node.position.set(1, 0, -.2); // max.z=-.15, the +Z entry face
    part.updateAABB();
    expect(detect(r, zone)).toBe(true);
    upper.node.position.y = .07; // min.y=-.03 > home.max.y: exclude it
    upper.updateAABB();
    expect(detect(r, zone)).toBe(false); // main +X belt wins again
  });

  it('T8e: a moved surface changes the sign latch on the following tick', () => {
    const r = rig(0);
    const { zone } = stopper(r);
    mu(r, 1.21); // min.x = 1.01, the entry face for -X
    r.belt.node.position.y = -.02;
    r.belt.updateAABB();
    const { belt: upper } = surface(-60);
    upper.node.position.x = 10;
    r.scene.add(upper.node);
    upper.updateAABB();
    r.manager.surfaces.push(upper);
    run(r);
    expect(zone.occupied).toBe(false); // main belt, initial +X sign

    upper.node.position.x = 0; // upper belt now overlaps home
    run(r);
    expect(upper.aabb.min.x).toBeLessThan(zone.homeBounds.min.x);
    expect(zone.occupied).toBe(false); // latch still selected the main belt's old AABB
    run(r);
    expect(zone.occupied).toBe(true); // latch now sees the upper belt's negative speed
    upper.drive!.currentSpeed = 0;
    run(r);
    expect(zone.occupied).toBe(true); // negative sign survives standstill
  });

  it('T9: both lateral axes must overlap home plus tolerance', () => {
    const r = rig(0);
    const { zone } = stopper(r);
    const part = mu(r, FACE, .2, .202);
    expect(detect(r, zone)).toBe(false);
    pose(part, FACE, .2005);
    expect(detect(r, zone)).toBe(true);
    part.node.position.y = .02; // min.y=-.03, above grown home max.y=-.039
    part.updateAABB();
    expect(detect(r, zone)).toBe(false);
  });

  it('T10: inactive, disabled Detect and follower authority each suppress detection', () => {
    const r = rig(0);
    const { zone, axis } = stopper(r, { DetectMode: 'AtStop', Activation: 'Signal', ActivationSignal: ENABLE });
    mu(r);
    expect(detect(r, zone)).toBe(true);
    axis.position.y = LOWER;
    run(r);
    expect(zone.singleReleaseReleased).toBe(true);
    r.store.setByPath(ENABLE, false);
    expect(detect(r, zone)).toBe(false); // no stale Released union before beginTick
    run(r);
    expect(zone.occupied).toBe(false);
    r.store.setByPath(ENABLE, true);
    zone.Detect = false;
    run(r);
    expect(zone.occupied).toBe(false);
    zone.Detect = true;
    zone.isOwner = false;
    run(r);
    expect(zone.occupied).toBe(false);
  });

  it('T11: real Viewer reset restores a preplaced MU with no surface and replays feedback before ticking', () => {
    const r = rig(0);
    const { zone } = stopper(r, { DetectMode: 'AtStop', SignalOccupied: OCC });
    const part = preplaced(r);
    run(r);
    pose(part, FACE + .3);
    resetViaViewer(r);
    expect(part.currentSurface).toBeNull();
    expect(part.aabb.max.x).toBeCloseTo(FACE, 8);
    expect(zone.occupied).toBe(true);
    expect(r.store.getBoolByPath(OCC)).toBe(true);
    const edges: boolean[] = [];
    zone.addOccupiedListener(value => edges.push(value));
    run(r);
    expect(zone.occupied).toBe(true);
    expect(edges).toEqual([]); // replay already published the final level
  });

  it.each(['reset', 'refresh'] as const)('T11b: %s selects the reset-pose belt below a frozen-local lift surface', path => {
    const r = rig(0);
    const { zone } = stopper(r, { DetectMode: 'AtStop', SignalOccupied: OCC });
    if (path === 'reset') preplaced(r); else mu(r);
    const lift = new Object3D();
    const liftHomeY = .5;
    lift.position.y = liftHomeY;
    const { belt: lifted } = surface(0);
    lifted.TransportDirection.set(0, 0, 1);
    lifted.reapplyConfig();
    lift.add(lifted.node);
    r.scene.add(lift);
    lifted.node.position.y = .02;
    lifted.node.updateMatrix();
    lifted.node.matrixAutoUpdate = false;
    lifted.node.matrixWorldAutoUpdate = true;
    lift.position.y = 0; // lift moved away from its authored raised position
    r.scene.updateMatrixWorld(true);
    lifted.updateAABB();
    r.manager.surfaces.push(lifted);
    run(r);
    expect(zone.occupied).toBe(false); // upper +Z surface wins before reset
    const resetLift = () => { lift.position.y = liftHomeY; };
    if (path === 'reset') resetViaViewer(r, [{ reset: resetLift }]);
    else { resetLift(); r.manager.refreshDetection(); }
    expect(lifted.aabb.min.y).toBeGreaterThan(zone.homeBounds.max.y);
    expect(zone.occupied).toBe(true);
    expect(r.store.getBoolByPath(OCC)).toBe(true);
    run(r);
    expect(zone.occupied).toBe(true);
  });

  it('T12: authoring warnings cover all three invalid combinations without changing old zones', () => {
    const base = {
      Detect: true, Block: true, Hold: false, Activation: 'Always',
      ActivationSignal: null, ActivationDrive: null, Size: { x: 20, y: 20, z: 300 },
    };
    expect(zoneRuleWarnings(base)).toEqual([]);
    expect(zoneRuleWarnings({ ...base, DetectMode: 'Overlap' })).toEqual([]);
    expect(zoneRuleWarnings({ ...base, DetectMode: 'AtStop', Block: false })).toEqual([
      expect.stringContaining('needs Block'),
    ]);
    expect(zoneRuleWarnings({ ...base, DetectMode: 'AtStop', Hold: true })).toEqual([
      expect.stringContaining('Hold'),
    ]);
    for (const window of [0, -1]) {
      expect(zoneRuleWarnings({ ...base, DetectMode: 'AtStop', DetectWindow: window })).toEqual([
        expect.stringContaining('DetectWindow'),
      ]);
    }
  });

  it('T14: plain Block without SingleRelease detects arrival, signal release, then departure', () => {
    const r = rig();
    const { zone } = stopper(r, {
      DetectMode: 'AtStop', SingleRelease: false, Activation: 'Signal', ActivationSignal: ENABLE,
    });
    const part = mu(r, .5);
    expect(detect(r, zone)).toBe(false); // home is computed without SingleRelease or a tick
    run(r, 120);
    expectAtFace(part);
    expect(zone.occupied).toBe(true);
    r.store.setByPath(ENABLE, false);
    run(r, 6);
    expect(zone.occupied).toBe(false);
    r.store.setByPath(ENABLE, true); // already departing, still overlaps home
    run(r);
    expect(part.aabb.min.x).toBeLessThan(1.01);
    expect(zone.occupied).toBe(false);
  });

  it.each([64, 0])('T15: window candidates agree on array/grid paths (threshold %i)', threshold => {
    const r = rig(0);
    r.manager.bruteForceThreshold = threshold;
    const { zone } = stopper(r, { DetectMode: 'AtStop', DetectWindow: 50 });
    // Only 5 mm long: the WHOLE AABB is past the 20 mm home box.
    const part = mu(r, FACE + .0499, .005);
    run(r); // indexes the MU through the real manager/grid path
    expect(zone.occupied).toBe(true);
    pose(part, FACE + .0501);
    r.manager.reindexMU(part);
    expect(detect(r, zone)).toBe(false);
  });

  it('T16: touching 15 mm MUs in a 20 mm window have overlapping detection intervals', () => {
    const r = rig(0);
    const { zone, axis } = stopper(r);
    const a = mu(r, FACE, .015, 0, 'A');
    const b = mu(r, FACE - .015, .015, 0, 'B');
    // The first is the token; use actual transport to let the touching follower
    // reach home, where SingleRelease arrests it. No false interval can occur.
    run(r);
    axis.position.y = LOWER;
    r.drive.currentSpeed = 60;
    for (let i = 0; i < 40; i++) {
      run(r);
      expect(zone.occupied).toBe(true);
    }
    expect(a.aabb.min.x).toBeGreaterThan(FACE);
    expectAtFace(b);
  });

  it('T18: schema reapply switches Overlap ↔ AtStop and window without a reset', () => {
    const r = rig(0);
    const { zone } = stopper(r, { DetectMode: 'Overlap' });
    mu(r, FACE + .03);
    expect(detect(r, zone)).toBe(true);
    const edit = (fields: Record<string, unknown>) => {
      applySchema(zone as unknown as Record<string, unknown>, RVZone.schema, {
        Size: { x: 20, y: 20, z: 300 }, Center: { x: 0, y: -50, z: 0 },
        Block: true, SingleRelease: true, ...fields,
      });
      zone.reapplyConfig();
    };
    edit({ DetectMode: 'AtStop', DetectWindow: 20 });
    expect(detect(r, zone)).toBe(false);
    edit({ DetectMode: 'AtStop', DetectWindow: 50 });
    expect(detect(r, zone)).toBe(true);
    edit({ DetectMode: 'Overlap' });
    expect(detect(r, zone)).toBe(true);
    expect(zone.DetectWindow).toBe(20);
  });

  it('parses malformed configuration defensively on load and reapply', () => {
    const r = rig(0);
    const { zone } = stopper(r, { DetectMode: 'unknown', DetectWindow: 'invalid' });
    expect(zone.DetectMode).toBe('Overlap');
    expect(zone.DetectWindow).toBe(20);
    Object.assign(zone, { DetectMode: null, DetectWindow: Infinity });
    zone.reapplyConfig();
    expect(zone.DetectMode).toBe('Overlap');
    expect(zone.DetectWindow).toBe(20);
    Object.assign(zone, { DetectMode: 'AtStop', DetectWindow: -5 });
    zone.reapplyConfig();
    expect(zone.DetectWindow).toBe(0);
  });

  it('declares the standard enum editor and the millimetre number editor with the validator minimum (> 0)', () => {
    expect(RVZone.schema.DetectMode).toMatchObject({
      type: 'enum', default: 'Overlap', enumMap: { Overlap: 'Overlap', AtStop: 'AtStop' },
    });
    expect(RVZone.schema.DetectWindow).toMatchObject({ type: 'number', default: 20, unit: 'mm', min: 0.1 });
  });

  it('eligibility excludes instanced, Rapier, removed, held and loaded MUs without requiring an MU surface', () => {
    const r = rig(0);
    const { zone } = stopper(r);
    const part = mu(r);
    expect(part.currentSurface).toBeNull();
    expect(detect(r, zone)).toBe(true);
    part.owner = 'rapier';
    expect(detect(r, zone)).toBe(false);
    part.owner = 'transport';
    part.markedForRemoval = true;
    expect(detect(r, zone)).toBe(false);
    part.markedForRemoval = false;
    part.heldBy = 'zone';
    expect(detect(r, zone)).toBe(false);
    part.heldBy = null;
    part.loadedOn = part;
    expect(detect(r, zone)).toBe(false);
    part.loadedOn = null;
    const inst = { isInstanced: true, aabb: part.aabb, markedForRemoval: false } as InstancedMovingUnit;
    r.manager.mus.splice(0, 1, inst);
    expect(detect(r, zone)).toBe(false);
  });
});
