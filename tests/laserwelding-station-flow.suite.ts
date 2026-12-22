// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the bundled Laser Welding fixtures live in the Private project (plan-2331).
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * laserwelding-station-flow.suite.ts — plan-539 §9: the LaserWeldingAssemblyStation
 * demo on ONE signal path (TIA tags as PLC signals, virtual PLC + plant behaviour).
 *
 * Loads the shipping demo GLB into a real test viewer and steps it
 * deterministically with `_tickOnce` (60 Hz). The GLB carries
 * `ConnectionMode { StartMode: 'Simulation' }` (plan-539 F15), so the viewer
 * starts disconnected by itself. The station control is the virtual PLC: eleven
 * Structured Text programs (PLC/*, auto-started on load) that write
 * only while `RV_SimulationMode` is TRUE; plant roots (`Logic_Plant_*`, Active:
 * Always) keep running in commissioning. Commissioning cases connect like a
 * live PLC interface does (connect + first write to a model `%Q`, F15b); its disconnect
 * returns to the saved StartMode.
 *
 * Production cycles are counted from the PLC side: every production unit sets
 * `SIM_Parked_<unit>` FALSE when it leaves its safe point and TRUE when its
 * cycle wraps — a rising edge is one completed cycle.
 *
 * Runs only in the private build (imports `@rv-private`, like the other plc tests).
 *
 * This module is the suite, not a test file: several test files call `defineStationFlowSuite`
 * with one model version and the PARTS they run (laserwelding-station-flow-v1-*.test.ts,
 * -v2-*.test.ts). Everything in one file ran past the per-file limit of the test lock inside a
 * full browser suite; one file per version still left V2 at 540–590 s of 600 s. The parts share
 * no state: every file loads its own viewer, and every case but the first ("from the load")
 * begins with `restart()`. Measured per part (desktopmsi, 2 workers, V1 / V2): start 88 / 96 s,
 * rounds 96 / 172 s, operation 127 / 197 s, commissioning 28 / 60 s.
 *
 * The scene graph is updated after every tick (`scene.updateMatrixWorld()`),
 * as the render loop does in the live viewer — transport surfaces riding a
 * lift read their world matrix from it.
 * A per-test wall-clock guard checks every 60 ticks because synchronous loops
 * block the browser runner's timeout; the guard is disabled during beforeAll.
 *
 * plan-570 (customer topology, edited in the WEB editor): `Transport01` drives the
 * lower return conveyor, `Transport02` the upper main conveyor; Stopper01
 * (separator) and Stopper02 (directly before Lift01) sit on the return conveyor
 * and are written only by the Lift01 program; the sim-only return stopper is
 * gone. Every cylinder runs in its valve mode (DoubleActing / SingleActingPositive).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { getPlcRuntime } from '../src/core/plc-control';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVLogicStep } from '../src/core/engine/rv-logic-step';
import { StepState } from '../src/core/engine/rv-logic-step';
import { collectPlantInternalSignals } from '../src/core/engine/rv-plant-internal-signals';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';
import { collectModelPlcSignals } from '../src/core/import/rv-plc-automap';
import { BELTS, VERSIONS, beltAxis, convertedStartDeviations, servoAxis, type LaserweldingVersion } from './helpers/laserwelding-versions';

/**
 * plan-2324 Phase 3: the whole flow runs against BOTH model versions — V1 (pneumatic-style cylinder
 * axes, Plus/Minus belts) and V2 (PLCopen Motion model). The shared assertions (flow, parts, modes,
 * fault handling) are identical; only the ACTUATOR OBSERVATION of the 13 converted drives is
 * version-dependent, and the fixed V1 time limits (decision log: V2 time does not matter) apply to V1 only.
 */
let MODEL = VERSIONS[0].model;
let MOTION = false;
const DT = 1 / 60;
/** Id of the emulated live PLC interface in the commissioning cases. */
const TEST_PLC = 'test-plc';
const PRODUCTION = ['Lift01', 'Buffer02', 'Entry', 'Station01', 'Station02', 'Station03', 'Station04', 'Station05', 'Lift02'];
/** The eleven ST programs of the station control (production units + operating modes + transport). */
const PROGRAMS = ['Modes', 'Transport', ...PRODUCTION];
const LIFT_X: [number, number][] = [[2.363, 2.700], [5.423, 5.760]];

interface MULike {
  getName(): string;
  heldBy: string | null;
  aabb: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } };
}
interface DriveLike { name: string; currentPosition: number; currentSpeed: number; isRunning: boolean; jogForward: boolean; jogBackward: boolean }
interface Root extends RVLogicStep { name: string; completedCycles: number; currentIndex: number; children: RVLogicStep[] }

let handle: TestViewerHandle;
let viewer: RVViewer;
let plc: PlcPlugin;
let simTime = 0;
let deadline = Infinity;
let testStartedAt = 0;
let testTimeout = 120_000;
let testName = '';
let budgetTicks = 0;

// ── Harness ──────────────────────────────────────────────────────────────

const v = (): any => viewer as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const store = () => v().signalStore;
const sig = (name: string): boolean => store().get(name) === true;
const setSig = (name: string, value: boolean): void => store().set(name, value);
const roots = (): Root[] => v().logicEngine.roots as Root[];
const rootByName = (name: string): Root => {
  const r = roots().find((x) => x.name === name);
  if (!r) throw new Error(`root ${name} missing`);
  return r;
};
const mus = (): MULike[] => v().transportManager.mus as MULike[];
const drives = (): DriveLike[] => v().drives as DriveLike[];
const drive = (name: string): DriveLike => {
  // The Lift drives share their node name with their PLC program (three.js dedups it to `<name>_1`).
  const d = drives().find((x) => x.name === name) ?? drives().find((x) => x.name === `${name}_1`);
  if (!d) throw new Error(`drive ${name} missing`);
  return d;
};

// ── Version-dependent actuator observation / forcing (plan-2324 Phase 3) ─────
// V1 drives the 13 converted drives with jog commands (belts) and HomePos/WorkPos (servo axes);
// V2 drives them with Drive_FollowPosition: the drive position follows `<name>_SetPos`, the belt
// "speed" is the follower's signed position delta, the end positions are derived from the position.
const convertedBelt = (name: string): boolean => MOTION && BELTS.some((b) => b.name === name);
/** The drive is commanded to move (V1: a jog command; V2 converted belt: the follower moves it). */
const driven = (name: string): boolean => convertedBelt(name)
  ? Math.abs(drive(name).currentSpeed) > 1e-9
  : (drive(name).jogForward || drive(name).jogBackward);
/** The drive is commanded to stand still and does not run (V1: no jog/run; V2 converted belt: no motion). */
const idle = (name: string): boolean => convertedBelt(name)
  ? Math.abs(drive(name).currentSpeed) <= 1e-9
  : !(drive(name).jogForward || drive(name).jogBackward || drive(name).isRunning);
/** V2: the integrating setpoint of a forced belt (a real PLC's MC_MoveVelocity), ticked in `tick`. */
const beltForces = new Map<string, { value: number; vel: number }>();
/** Queue controller values before each viewer step; flush at the real interface PRE phase. */
let controllerTick: (() => void) | undefined;
let controllerFlush: (() => void) | undefined;
function unforceAll(): void {
  beltForces.clear();
  store().unforceAll();
}
/** Force a belt like a connected PLC: dir 1 = Plus, -1 = Minus, 0 = off. */
function forceBelt(name: string, dir: 1 | -1 | 0): void {
  const b = beltAxis(name);
  if (!MOTION) {
    if (dir === -1) store().forceSignal(`${b.v1}_Minus`, true);
    else store().forceSignal(`${b.v1}_Plus`, dir === 1);
    return;
  }
  const sp = `${name}_SetPos`;
  if (dir === 0) {
    beltForces.delete(sp);
    store().forceSignal(sp, drive(name).currentPosition); // hold where it is
    return;
  }
  const value = drive(name).currentPosition;
  beltForces.set(sp, { value, vel: dir * b.speed });
  store().forceSignal(sp, value);
}
/** Force a servo axis to its end position like a connected PLC (V1: HomePos/WorkPos, V2: SetPos). */
function forceAxis(axis: string, to: 'home' | 'work'): void {
  const a = servoAxis(axis);
  if (!MOTION) {
    store().forceSignal(`${a.prefix}_${to === 'home' ? 'WorkPos' : 'HomePos'}`, false);
    store().forceSignal(`${a.prefix}_${to === 'home' ? 'HomePos' : 'WorkPos'}`, true);
    return;
  }
  store().forceSignal(`${a.prefix}_SetPos`, to === 'home' ? a.home : a.work);
}

/** Completed cycles per production unit (rising edges of SIM_Parked_<unit>) since the last restart. */
const cycleCount: Record<string, number> = {};
const lastParked: Record<string, boolean> = {};
function resetCycleCounts(): void {
  for (const r of PRODUCTION) { cycleCount[r] = 0; lastParked[r] = sig(`SIM_Parked_${r}`); }
}

function tick(seconds: number, each?: () => void): void {
  const n = Math.max(1, Math.round(seconds / DT));
  for (let i = 0; i < n; i++) {
    if (budgetTicks++ % 60 === 0) {
      const now = performance.now();
      if (now > deadline) {
        throw new Error(`wall-clock budget exceeded: ${testName} ran ${((now - testStartedAt) / 1000).toFixed(1)} s, its timeout is ${testTimeout / 1000} s, at sim time ${simTime.toFixed(2)} s — the synchronous tick loop blocks the browser runner, which cannot enforce the timeout itself`);
      }
    }
    for (const [sp, f] of beltForces) { f.value += f.vel * DT; store().forceSignal(sp, f.value); }
    controllerTick?.();
    v()._tickOnce(DT);
    viewer.scene.updateMatrixWorld();
    simTime += DT;
    for (const r of PRODUCTION) {
      const p = sig(`SIM_Parked_${r}`);
      if (p && !lastParked[r]) cycleCount[r]++;
      lastParked[r] = p;
    }
    each?.();
  }
}

/** The ST programs of the station — every one running, none in error. */
const plcPrograms = () => getPlcRuntime()!.programs().filter((p) => PROGRAMS.includes(p.name));
function expectPlcHealthy(label = ''): void {
  const progs = plcPrograms();
  expect(progs.map((p) => p.name).sort(), `${label} programs`).toEqual([...PROGRAMS].sort());
  for (const p of progs) {
    expect(p.lastError, `${label} ${p.name} error`).toBeNull();
    expect(p.state, `${label} ${p.name} state`).toBe('running');
  }
  expect(getPlcRuntime()!.conflicts(), `${label} outputs written by two programs`).toEqual([]);
}
/**
 * Every program runs — the final state check after `whenProgramsReady()` / `whenResetSettled()`
 * (plan-602 F11: the plugin's own promises, no wall-clock polling).
 */
function plcRunning(): void {
  const progs = plcPrograms();
  if (progs.length === PROGRAMS.length && progs.every((p) => p.state === 'running')) return;
  throw new Error(`PLC programs not running: ${JSON.stringify(plcPrograms().map((p) => [p.name, p.state, p.lastError]))}`);
}

/** Tick until `pred` holds; returns the elapsed sim time or throws after `max` s. */
function until(pred: () => boolean, max: number, what: string): number {
  const t0 = simTime;
  for (let i = 0; i < Math.round(max / DT); i++) {
    if (pred()) return simTime - t0;
    tick(DT);
  }
  if (pred()) return simTime - t0;
  const near = mus().filter((m) => m.aabb.min.x < 3.3)
    .map((m) => `${m.getName()}@${m.aabb.min.x.toFixed(3)},${m.aabb.min.y.toFixed(3)}`).join(' ');
  const steps = PRODUCTION.map((r) => `${r}:${sig(`SIM_Parked_${r}`) ? 'parked' : 'busy'}/${cycleCount[r]}/step ${getPlcRuntime()?.program(r)?.watch().get('Step') ?? '?'}`).join(' ');
  const b2 = drive('Belt_Lift02');
  const l2 = mus().filter((m) => m.aabb.min.x > 5.0).map((m) => `${m.getName()}@${m.aabb.min.x.toFixed(3)},${m.aabb.min.y.toFixed(3)}`).join(' ');
  const idx = mus().filter((m) => m.aabb.min.x >= 3.3 && m.aabb.min.x < 4.9 && m.aabb.min.y > 0.85)
    .map((m) => `${m.getName()}@${m.aabb.min.x.toFixed(3)},${m.aabb.min.y.toFixed(3)}${m.heldBy ? `[${m.heldBy}]` : ''}`).join(' ');
  const lifts = [1, 2, 3, 4, 5].map((k) => `${k}:${sig(`FG_TS_Index0${k}_Y_Lift_InHome`) ? 'down' : 'up'}`).join(' ');
  const diag = `[index MUs: ${idx}; lifts ${lifts}] [Belt_Lift02 jog ${b2.jogForward}/${b2.jogBackward} run ${b2.isRunning} pos ${b2.currentPosition.toFixed(0)}; ME ${sig('SIM_MotionEnable')}; L2exit ${sig('FG_TS_Lift02_B_Exit')} L2det ${sig('FG_TS_Lift02_B_Detect')} Minus ${sig('FG_TS_Lift02_M_Conveyor_Minus')}; MUs x>5: ${l2}]`;
  throw new Error(`timeout after ${max} s: ${what} [MUs x<3.3: ${near}] [steps: ${steps}] [conn: ${viewer.connectionState}] ${diag}`);
}

function press(name: string, seconds = 0.5): void {
  setSig(name, true);
  tick(seconds);
  setSig(name, false);
}

/** Simulation reset in the "no PLC connected" state; every operator input released. */
async function restart(): Promise<void> {
  controllerTick = undefined;
  controllerFlush = undefined;
  unforceAll();
  for (const b of ['BT4_AutoStart', 'BT5_AutoStop', 'BT6_Ack', 'BT8_ImmediateStop', 'BT3_SingleStep', 'BT7_Reset']) setSig(b, false);
  setSig('i_SS_ESTOP1', true);
  setSig('i_SS_ESTOP2', true);
  for (const c of ['FG01', 'FG02', 'FG05']) setSig(`SIM_${c}_ForceNOK`, false);
  // A lost connection HOLDS the model in PLC (rv-connection-mode.ts: connection loss keeps PLC); the
  // virtual PLC returns only when the operator switches back to Simulation. Both steps, as a user does them.
  viewer.connectionMode.interfaceDisconnected(TEST_PLC);
  viewer.connectionMode.setMode('Simulation');
  expect(viewer.connectionState, 'Simulation start mode').toBe('Disconnected');
  tick(DT); // the logic engine takes the connection state over on its next tick
  viewer.resetSimulation(); // also a COLD reset of every PLC program (asynchronous)
  // plan-2324 F4b/F7: the reset must leave every converted drive AND its follower setpoint at the start
  // position — a stale setpoint jumps the drive to its old target on the first tick (read synchronously).
  if (MOTION) expect(convertedStartDeviations(drive, (n) => store().get(n), true), 'reset: converted drives and setpoints at their start position').toEqual([]);
  await plc.whenResetSettled();
  plcRunning();
  tick(DT);
  resetCycleCounts();
}

const cycles = (): Record<string, number> => ({ ...cycleCount });
const allParked = (): boolean => PRODUCTION.every((r) => sig(`SIM_Parked_${r}`));
const towerOff = (): boolean => ['SignalTower_Green', 'SignalTower_Blue', 'SignalTower_Red'].every((t) => !sig(t));

/** Drives that must hold during a fault: every cylinder and motor (sim helper and doors excluded). */
const HELD_EXCLUDE = /^Door_/;
function snapshotDrives(): Map<string, number> {
  return new Map(drives().filter((d) => !HELD_EXCLUDE.test(d.name)).map((d) => [d.name, d.currentPosition]));
}
function movedSince(snap: Map<string, number>): string[] {
  const moved: string[] = [];
  for (const [name, pos] of snap) if (Math.abs(drive(name).currentPosition - pos) > 1e-6) moved.push(name);
  return moved;
}

/** plan-569: the single parts carry a tag (Valve / Connector / Cap); the pallets carry `Pallet` (plan-2361), which counts as no part tag. */
const partTag = (m: MULike): string => { const t = ((m as any).node?.userData?.tag as string | undefined) ?? ''; return t === 'Pallet' ? '' : t; }; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * plan-569 F9: an overlap is an ASSEMBLY CONTACT, not a collision, when a part
 * held by a grip sits in the seat of a carrier (pallet jig, seat depth > 0) —
 * the part is picked out of / placed into the jig — within that seat depth.
 */
function isAssemblyContact(a: any, b: any): boolean { // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const [part, carrier] of [[a, b], [b, a]]) {
    if (part.heldBy !== 'grip' || !(carrier.loadSeatDepth > 0)) continue;
    const depth = carrier.aabb.max.y - part.aabb.min.y;
    if (depth <= carrier.loadSeatDepth + 0.005) return true;
  }
  return false;
}

/** Plant-level invariants sampled during a run (plan-530 criteria; plan-569: parts are loads or held). */
function checkPlant(failures: string[]): void {
  const list = mus();
  for (const m of list) {
    if (partTag(m)) continue; // a part on the feeder, in a gripper or released into the cap sink — not a pallet
    const cx = (m.aabb.min.x + m.aabb.max.x) / 2;
    const onLift = LIFT_X.some(([a, b]) => cx > a - 0.05 && cx < b + 0.05);
    if (!onLift && m.aabb.min.y > 0.6 && m.aabb.min.y < 0.88) failures.push(`t=${simTime.toFixed(2)} ${m.getName()} sunk (bottom ${m.aabb.min.y.toFixed(3)})`);
  }
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i].aabb, b = list[j].aabb, e = 0.001;
      if (a.min.x + e < b.max.x && a.max.x - e > b.min.x && a.min.y + e < b.max.y && a.max.y - e > b.min.y
        && a.min.z + e < b.max.z && a.max.z - e > b.min.z && !isAssemblyContact(list[i], list[j])) {
        failures.push(`t=${simTime.toFixed(2)} overlap ${list[i].getName()} / ${list[j].getName()}`);
      }
    }
  }
}

/**
 * plan-569 F9: the load trees of all pallets, recursively, with CURRENT AABBs —
 * every load keeps its offset to its carrier while it stays loaded (drift < 0.1 mm).
 */
const loadOffsetsRef = new Map<object, { carrier: object; x: number; y: number; z: number }>();
function checkLoadTrees(failures: string[]): void {
  const visit = (carrier: any): void => { // eslint-disable-line @typescript-eslint/no-explicit-any
    for (const l of carrier.loadedMus) {
      l.updateAABB(); carrier.updateAABB();
      const c = l.aabb.center, p = carrier.aabb.center;
      const off = { carrier, x: c.x - p.x, y: c.y - p.y, z: c.z - p.z };
      const ref = loadOffsetsRef.get(l);
      if (ref && ref.carrier === carrier) {
        const d = Math.hypot(off.x - ref.x, off.y - ref.y, off.z - ref.z);
        if (d > 0.0001) failures.push(`t=${simTime.toFixed(2)} ${l.getName()} drifts ${(d * 1000).toFixed(3)} mm on ${carrier.getName()}`);
      } else loadOffsetsRef.set(l, off);
      visit(l);
    }
  };
  const before = new Set(loadOffsetsRef.keys());
  const seen = new Set<object>();
  const visitSeen = (carrier: any): void => { for (const l of carrier.loadedMus) { seen.add(l); visitSeen(l); } }; // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const m of mus()) if (!partTag(m)) { visit(m); visitSeen(m); }
  // A load that left its carrier (picked, removed) starts a NEW reference when it is loaded again.
  for (const l of before) if (!seen.has(l)) loadOffsetsRef.delete(l);
}

/**
 * The parts a test file can run. `start`: from the load and the long production run;
 * `rounds`: two complete pallet rounds; `operation`: operator window, BT5/BT8, E-stop, reset;
 * `commissioning`: a PLC connected.
 */
export type StationFlowPart = 'start' | 'rounds' | 'operation' | 'commissioning';

/** Declares the station flow of ONE model version, limited to the given parts; called once per test file. */
export function defineStationFlowSuite(ver: LaserweldingVersion, parts: readonly StationFlowPart[]): void { describe(`LaserWeldingAssemblyStation ${ver.id}${ver.motion ? ' (Motion)' : ''}`, () => {
  /** V2 runs longer: the Motion model's cycle time does not matter (decision log), only the flow. */
  const T = (ms: number): number => (ver.motion ? ms * 4 : ms);
  const has = (part: StationFlowPart): boolean => parts.includes(part);

  beforeAll(async () => {
    MODEL = ver.model; MOTION = ver.motion;
    handle = await createTestViewer('webgl', MOTION ? { desRunner: false } : undefined);
    viewer = handle.viewer;
    if (MOTION) {
      // V2 harness requirements (plan-2324 Phase 2 smoke): continuous commissioning only, and the
      // motion components registered like features/plc.body.ts does — otherwise no MotionGroup
      // is constructed and every AXIS_REF is refused as unbound.
      if (!viewer.modes.has('commissioning')) viewer.modes.register({ id: 'commissioning', label: 'Commissioning', runtime: 'simulation' });
      viewer.modes.setMode('commissioning');
      registerMotionComponents();
      viewer.use({ id: 'test-plc-incoming', onFixedUpdatePre: () => controllerFlush?.() });
    }
    // The virtual PLC as the internal build wires it (features/plc.register):
    // component first, so the PLCProgram nodes are constructed during the load.
    registerPlcProgramComponent();
    plc = new PlcPlugin();
    viewer.use(plc, 'internal');
    await viewer.loadModel(MODEL);
    // Let the asynchronous post-load work settle — the scene, and the auto-start of
    // the Active programs (plan-602 F11: state, not a wall-clock beat).
    await viewer.whenSceneReady();
    await plc.whenProgramsReady();
    plcRunning();
    // Online view: VAR values (the step of every chain) in the watch — for the timeout diagnostics.
    for (const p of PROGRAMS) getPlcRuntime()!.program(p)!.setOnlineView?.(true);
    viewer.scene.updateMatrixWorld();
    resetCycleCounts();
  }, T(240_000));

  afterAll(() => handle?.dispose());

  beforeEach((ctx) => {
    testStartedAt = performance.now();
    testTimeout = ctx.task.timeout ?? 120_000;
    testName = ctx.task.name;
    deadline = testStartedAt + testTimeout;
    budgetTicks = 0;
  });

  afterEach(() => {
    controllerTick = undefined;
    controllerFlush = undefined;
    deadline = Infinity;
  });

  // ── 1. Simulation ────────────────────────────────────────────────────────

  if (has('start') || has('rounds')) describe('plan-539 — simulation (virtual PLC, no PLC connected)', () => {
    if (has('start')) it('starts in Simulation from the GLB (ConnectionMode StartMode) — no explicit connection state', async () => {
      expect(viewer.connectionState).toBe('Disconnected');
      const s = viewer.connectionMode.state;
      expect(s.mode).toBe('Simulation');
      expect(s.startMode).toBe('Simulation');
      expect(s.source).toBe('model');
      expect(s.componentPath?.endsWith('ConnectionMode')).toBe(true);
      expect(roots().filter((r) => r.name.startsWith('Logic_PLC_')), 'no LogicStep station control left').toEqual([]);
      tick(1);
      expectPlcHealthy('after load');
      expect(sig('SIM_AutoRelease')).toBe(true);
      // The demo runs straight from the load (no reset) — as in the live viewer.
      tick(60);
      const c = cycles();
      for (const r of PRODUCTION) expect(c[r], `${r} from load ${JSON.stringify(c)}`).toBeGreaterThanOrEqual(1);
    }, T(120_000));

    if (has('start')) it(`runs ${ver.motion ? 'until every unit has 10 cycles' : '240 s'}: no sunk pallet, no overlap, exact stops at Stopper01/02 (return) and Stopper03 (main), every production root >= 10 cycles`, async () => {
      await restart();
      expect(v().logicEngine.warnings).toEqual([]);
      const failures: string[] = [];
      // plan-570: Stopper01/02 hold on the return conveyor (flow −X, the pallet's min.x touches the face),
      // Stopper03 on the main conveyor (flow +X, max.x touches the face).
      const STOPS = [['Stopper01', 3.050, 'return'], ['Stopper02', 2.745, 'return'], ['Stopper03', 3.195, 'main']] as const;
      const exact: Record<string, number[]> = { Stopper01: [], Stopper02: [], Stopper03: [] };
      // Only a pallet at REST counts (same front as one sample earlier) — Detect already
      // reports a pallet that is still running in within the contact tolerance.
      const lastFront = new Map<string, number>();
      let samples = 0;
      const sample = (): void => {
        if (++samples % 30 !== 0) return;
        checkPlant(failures);
        checkLoadTrees(failures);
        for (const [s, face, belt] of STOPS) {
          if (!sig(`FG_TS_${s}_B_Detect`) || !sig(`FG_TS_${s}_Y_Stopper_InHome`)) continue;
          const front = (m: MULike) => (belt === 'main' ? m.aabb.max.x : m.aabb.min.x);
          const held = mus().find((m) => (belt === 'main' ? m.aabb.min.y > 0.88 : m.aabb.min.y < 0.6) && Math.abs(front(m) - face) < 0.02);
          if (!held) continue;
          const key = `${s}/${held.getName()}`;
          const prev = lastFront.get(key);
          lastFront.set(key, front(held));
          if (prev !== undefined && Math.abs(prev - front(held)) < 1e-6) exact[s].push(front(held));
        }
      };
      if (!MOTION) tick(240, sample);
      else {
        // V2: the take time does not matter (decision log) — run until every unit has its >= 10 cycles.
        const t0 = simTime;
        while (!PRODUCTION.every((r) => cycleCount[r] >= 10)) {
          if (simTime - t0 > 1200) throw new Error(`10 cycles per unit not reached in 1200 s: ${JSON.stringify(cycles())}`);
          tick(DT, sample);
        }
      }
      expect(failures).toEqual([]);
      for (const [s, face] of STOPS) {
        expect(exact[s].length, `${s} samples`).toBeGreaterThan(10);
        for (const x of exact[s]) expect(Math.abs(x - face), `${s} front ${x}`).toBeLessThan(0.004);
      }
      const c = cycles();
      for (const r of PRODUCTION) expect(c[r], `${r} cycles ${JSON.stringify(c)}`).toBeGreaterThanOrEqual(10);
      const init = rootByName('Logic_Plant_Init');
      expect(init.children[init.currentIndex].name).toBe('D8_Hold');
      expect(sig('SignalTower_Green')).toBe(true);
      expect(sig('SIM_MotionEnable')).toBe(true);
      expectPlcHealthy('after 240 s');
    }, T(120_000));

    if (has('rounds')) it('plan-569 F7/F9: two complete rounds with the same 14 pallets (parts as loads, caps on and off), no blocked seat, no jam', async () => {
      await restart();
      const pallets = mus().filter((m) => !partTag(m)).map((m) => m.getName()).sort();
      expect(pallets.length).toBe(14);
      // One round = every pallet passes Stopper02 (directly before Lift01) once.
      const passes: Record<string, number> = Object.fromEntries(pallets.map((p) => [p, 0]));
      let lastDetect = sig('FG_TS_Stopper02_B_Detect');
      const failures: string[] = [];
      let samples = 0;
      loadOffsetsRef.clear();
      const t0 = simTime;
      while (!Object.values(passes).every((n) => n >= 2)) {
        if (simTime - t0 > (MOTION ? 1500 : 600)) throw new Error(`two rounds not reached in ${MOTION ? 1500 : 600} s: ${JSON.stringify(passes)}`);
        tick(DT);
        const d = sig('FG_TS_Stopper02_B_Detect');
        if (d && !lastDetect) {
          const at = mus().find((m) => !partTag(m) && m.aabb.min.y < 0.6 && Math.abs(m.aabb.min.x - 2.745) < 0.03);
          if (at) passes[at.getName()]++;
        }
        lastDetect = d;
        if (++samples % 30 === 0) { checkPlant(failures); checkLoadTrees(failures); }
      }
      expect(mus().filter((m) => !partTag(m)).map((m) => m.getName()).sort(), 'same 14 pallet identities').toEqual(pallets);
      expect(failures).toEqual([]);
      const { getProblems } = await import('../src/core/hmi/problems-store');
      expect(getProblems().filter((p) => p.code === 'grip-seat-occupied'), 'no blocked seat').toEqual([]);
      expectPlcHealthy('after two rounds');
    }, T(300_000));
  });

  if (has('operation')) describe('plan-539 F6 / F6b — operator window tags, E-stops and tower lamps', () => {
    it('the 3D panel is gone, every operator-window tag is in the model; BT5 is a momentary pulse; the tower lamps follow their signals', async () => {
      await restart();
      tick(1);
      const reg = v().registry;
      // F6b: the operator panel is a window, not 3D buttons — plan-543: the window
      // comes from the GLB's WebOperatorPanel (no model plugin), one per component.
      const wrappers = [...reg.getAll('PushButton3D'), ...reg.getAll('HandleSwitch3D'), ...reg.getAll('EmergencyButton3D')];
      expect(wrappers.length).toBe(0);
      expect(v().scene.getObjectByName('Panel_PLC')).toBeUndefined();
      await viewer.webOperatorPanels.whenReady();
      const panels = viewer.webOperatorPanels.entries;
      expect(panels.map((e) => [e.nodePath.split('/').pop(), e.panelId, e.title, e.errors.length])).toEqual([
        ['OperatorPanel', 'laserwelding-operator-panel', 'Operator panel', 0],
      ]);
      expect(viewer.getPlugins().some((p) => p.id === 'laserwelding-operator-panel')).toBe(false);
      const panel = panels[0].controller;
      expect(panel.getSnapshot().ready).toBe(true);
      expect(panel.signalNames).toHaveLength(23);
      for (const name of panel.signalNames) expect(store().get(name), `${name} in the model`).not.toBeUndefined();
      // The window writes as an operator: BT6 through the panel reaches the signal.
      panel.write('BT6_Ack', true);
      expect(sig('BT6_Ack')).toBe(true);
      panel.write('BT6_Ack', false);
      // NC E-stops report OK while released; the latching selectors start on (control on, Automatic).
      expect(sig('i_SS_ESTOP1') && sig('i_SS_ESTOP2')).toBe(true);
      expect(sig('BT1_ControlOnOff') && sig('BT2_OpMode')).toBe(true);
      press('BT5_AutoStop');
      expect(sig('BT5_AutoStop')).toBe(false);
      expect(sig('SIM_AutoRelease')).toBe(false);
      // Lamps: 3 tower lamps of the CAD + the added blue segment (the button lamps are in the window).
      interface LampLike { node: { name: string }; SignalLampOn: unknown; isLit(): boolean }
      const lamps: LampLike[] = reg.getAll('Lamp').map((e: { instance: LampLike }) => e.instance);
      expect(lamps.length).toBe(4);
      for (const l of lamps) expect(typeof l.SignalLampOn, `${l.node.name} bound`).toBe('string');
      until(() => sig('SignalTower_Blue') || towerOff(), 20, 'stopping or stopped');
      const lampNames = lamps.map((l) => l.node.name).join(',');
      const blue = lamps.find((l) => l.node.name.startsWith('SignalTower_Blue'))!;
      expect(blue, lampNames).toBeTruthy();
      expect(blue.isLit()).toBe(sig('SignalTower_Blue'));
      until(() => allParked() && towerOff(), 30, 'Stopped');
      expect(blue.isLit()).toBe(false);
      press('BT4_AutoStart');
      const green = lamps.find((l) => l.node.name.startsWith('LAMP.G_1'))!;
      expect(green, lampNames).toBeTruthy();
      expect(sig('SignalTower_Green')).toBe(true);
      expect(green.isLit()).toBe(true);
    }, T(120_000));
  });

  // ── 2. Operating modes ───────────────────────────────────────────────────

  if (has('operation')) describe('plan-539 F8 — BT5 stop at the end of the cycle, BT4 start', () => {
    /** One cycle of the slowest production root in the 240 s run (>= 14 cycles), sim seconds. */
    const ONE_CYCLE_S = 240 / 14;

    function stopAndExpectStopped(label: string): void {
      setSig('BT5_AutoStop', true);
      tick(0.1);
      expect(sig('SIM_AutoRelease'), label).toBe(false);
      let sawBlue = false;
      const t = until(() => {
        if (sig('SignalTower_Blue')) sawBlue = true;
        return allParked() && !sig('SIM_Stopping');
      }, MOTION ? 240 : 60, `${label}: Stopped`);
      setSig('BT5_AutoStop', false);
      if (!MOTION) expect(t, `${label}: time to Stopped`).toBeLessThanOrEqual(ONE_CYCLE_S);
      expect(sawBlue || t < 0.2, `${label}: tower blue while stopping`).toBe(true);
      expect(allParked(), label).toBe(true);
      tick(0.1);
      expect(towerOff(), `${label}: tower off`).toBe(true);
      // Stopped means stopped: no cylinder or lift motion any more (belts keep running).
      const snap = snapshotDrives();
      tick(3);
      expect(movedSince(snap).filter((n) => !/^Belt_(Main|Return)$/.test(n)), `${label}: motion while stopped`).toEqual([]);
    }

    it('BT5 in normal production → Stopped within one cycle, tower blue → off; BT4 → runs again', async () => {
      await restart();
      tick(30);
      stopAndExpectStopped('normal');
      const before = cycles();
      press('BT4_AutoStart');
      expect(sig('SIM_AutoRelease')).toBe(true);
      expect(sig('SignalTower_Green')).toBe(true);
      if (MOTION) until(() => PRODUCTION.every((r) => cycleCount[r] > before[r]), 400, 'every unit runs again'); // time does not matter in V2
      else tick(40);
      const after = cycles();
      for (const r of PRODUCTION) expect(after[r], `${r} runs again`).toBeGreaterThan(before[r]);
    }, T(120_000));

    it('BT5 during material shortage (no pallet at the entry stopper)', async () => {
      await restart();
      tick(10);
      until(() => !sig('FG_TS_Stopper03_B_Detect'), 120, 'entry without pallet');
      stopAndExpectStopped('material shortage');
    }, T(120_000));

    it('BT5 with back-pressure (pallets queued on the return conveyor)', async () => {
      await restart();
      tick(10);
      const queued = () => mus().filter((m) => m.aabb.min.y < 0.6 && m.aabb.max.x < 5.4).length;
      until(() => sig('FG_TS_Stopper01_B_Detect') && sig('FG_TS_Stopper02_B_Detect') && queued() >= 5, 180, 'return queue >= 5');
      stopAndExpectStopped('back-pressure');
    }, T(120_000));

    it('BT5 during a Lift01 hand-over', async () => {
      await restart();
      tick(10);
      until(() => (MOTION ? driven('Belt_Lift01') : (sig('FG_TS_Lift01_M_Conveyor_Minus') || sig('FG_TS_Lift01_M_Conveyor_Plus'))), 120, 'Lift01 hand-over');
      stopAndExpectStopped('Lift01 hand-over');
    }, T(120_000));
  });

  // ── 3. Faults ────────────────────────────────────────────────────────────

  if (has('operation')) describe('plan-539 F7/F8c/F14 — immediate stop, E-stop, Ack, Auto start (no reset)', () => {
    /** One cycle of the slowest production root in the 240 s run (>= 14 cycles), sim seconds. */
    const ONE_CYCLE_S = 240 / 14;

    function expectHeld(label: string, seconds = 2): void {
      const snap = snapshotDrives();
      tick(seconds);
      expect(movedSince(snap), `${label}: drives moved`).toEqual([]);
    }

    /** F8c step 3: Auto start after Ack — every production root completes a cycle again within one cycle time. */
    function autoStartAndExpectRecovery(label: string): void {
      const before = cycles();
      press('BT4_AutoStart', 0.2);
      expect(sig('SIM_FaultLatch'), `${label}: latch cleared`).toBe(false);
      expect(sig('SIM_MotionEnable'), `${label}: motion enabled`).toBe(true);
      expect(sig('SIM_AutoRelease'), `${label}: Auto`).toBe(true);
      expect(sig('SignalTower_Green'), `${label}: tower green`).toBe(true);
      if (!MOTION) expect(sig('FG_TS_Transport01_M_Conveyor_Plus') && sig('FG_TS_Transport02_M_Conveyor_Plus'), `${label}: belts on`).toBe(true);
      else {
        // V2: the MC powers up and issues a fresh Execute edge — the belts move again within a second.
        const p0 = { m: drive('Belt_Main').currentPosition, r: drive('Belt_Return').currentPosition };
        tick(1);
        expect(Math.abs(drive('Belt_Main').currentPosition - p0.m), `${label}: Belt_Main on`).toBeGreaterThan(1);
        expect(Math.abs(drive('Belt_Return').currentPosition - p0.r), `${label}: Belt_Return on`).toBeGreaterThan(1);
      }
      const failures: string[] = [];
      let samples = 0;
      const t = until(() => {
        if (++samples % 30 === 0) checkPlant(failures);
        const c = cycles();
        return PRODUCTION.every((r) => c[r] > before[r]);
      }, MOTION ? 400 : ONE_CYCLE_S, `${label}: every production root cycles again`);
      if (!MOTION) expect(t, `${label}: time to the last completed cycle`).toBeLessThanOrEqual(ONE_CYCLE_S);
      tick(10, () => { if (++samples % 30 === 0) checkPlant(failures); });
      expect(failures, `${label}: sunk / overlap`).toEqual([]);
      expect(v().logicEngine.warnings).toEqual([]);
      expectPlcHealthy(label);
    }

    it('BT8 during a Lift01 hand-over: every cylinder AND motor stops; Auto start before Ack is ignored; Ack → Auto start continues mid-cycle', async () => {
      await restart();
      tick(30); // steady state: past the pipeline fill after a reset
      // plan-570: the Lift01 hand-over is shorter now (no stopper on the main conveyor), so the FG05
      // motors no longer reliably run at the same moment — they are checked whenever they do.
      until(() => (MOTION ? driven('Belt_Lift01')
        : (sig('FG_TS_Lift01_M_Conveyor_Minus') || sig('FG_TS_Lift01_M_Conveyor_Plus')) && drive('Belt_Lift01').isRunning),
        180, 'Lift01 belt moving');
      const running = ['Belt_Main', 'Belt_Return', 'Belt_Lift01', 'VM_FG05_Bunker', 'VM_FG05_Conveyor']
        .filter(driven);
      for (const m of ['Belt_Main', 'Belt_Return', 'Belt_Lift01']) expect(running, `${m} runs before the fault`).toContain(m);
      const liftCycles = cycleCount.Lift01;
      press('BT8_ImmediateStop', 0.2);
      expect(sig('SIM_FaultLatch')).toBe(true);
      expect(sig('SIM_MotionEnable')).toBe(false);
      expect(sig('SignalTower_Red')).toBe(true);
      expect(sig('BT6_ErrFltLight')).toBe(true);
      expect(sig('SIM_AutoRelease')).toBe(false);
      for (const m of ['Belt_Main', 'Belt_Return', 'Belt_Lift01', 'Belt_Lift02', 'VM_FG05_Bunker', 'VM_FG05_Conveyor']) {
        expect(idle(m), `${m} stopped`).toBe(true);
      }
      expectHeld('fault, BT8 released');
      // Auto start before Ack is ignored — also after the Ack that follows.
      press('BT4_AutoStart');
      expect(sig('SIM_FaultLatch')).toBe(true);
      expectHeld('BT4 before Ack', 1);
      press('BT6_Ack');
      expect(sig('SIM_FaultActive')).toBe(false);
      expect(sig('SignalTower_Red')).toBe(false);
      expect(sig('BT6_ErrFltLight')).toBe(false);
      expect(sig('SIM_FaultLatch')).toBe(true);
      expect(sig('SIM_AutoRelease')).toBe(false);
      expectHeld('acknowledged, motion still held', 3);
      // The hand-over was interrupted, not restarted: the Lift01 root has not wrapped.
      expect(cycleCount.Lift01).toBe(liftCycles);
      autoStartAndExpectRecovery('BT8 during Lift01 hand-over');
    }, T(120_000));

    it('BT8 in normal production → Ack → Auto start: all production roots cycle again within one cycle', async () => {
      await restart();
      tick(60); // plan-570: steady state — Lift01 completes its first cycle ~55 s after a reset
      press('BT8_ImmediateStop', 0.2);
      expectHeld('fault');
      press('BT6_Ack');
      expectHeld('acknowledged');
      autoStartAndExpectRecovery('BT8 normal production');
    }, T(120_000));

    it('E-stop: hold, tower red; Ack with the E-stop pressed is ignored; released → Ack → Auto start runs again', async () => {
      await restart();
      tick(60); // plan-570: steady state — Lift01 completes its first cycle ~55 s after a reset
      setSig('i_SS_ESTOP1', false);
      tick(DT * 3);
      expect(sig('SIM_MotionEnable')).toBe(false);
      expect(sig('SignalTower_Red')).toBe(true);
      expect(sig('q_SS_ESTOP1')).toBe(true);
      expectHeld('E-stop pressed');
      press('BT6_Ack'); // E-stop still pressed → no ack
      expect(sig('SIM_FaultActive')).toBe(true);
      press('BT4_AutoStart'); // neither acknowledged nor released → ignored
      expect(sig('SIM_FaultLatch')).toBe(true);
      setSig('i_SS_ESTOP1', true);
      expectHeld('E-stop released, latched');
      expect(sig('SIM_MotionEnable')).toBe(false);
      press('BT6_Ack');
      expect(sig('SIM_FaultActive')).toBe(false);
      expect(sig('q_SS_ESTOP1')).toBe(false);
      expectHeld('after Ack');
      autoStartAndExpectRecovery('E-stop');
    }, T(120_000));

    it('a simulation reset still recovers from a latched fault', async () => {
      await restart();
      tick(10);
      press('BT8_ImmediateStop', 0.2);
      expect(sig('SIM_FaultLatch')).toBe(true);
      await restart();
      expect(sig('SIM_FaultLatch')).toBe(false);
      expect(sig('SIM_MotionEnable')).toBe(true);
      // Pipeline fill after the reset: Lift01 needs a pallet up the return conveyor first
      // (plan-570: ~55 s — Lift01 hands a pallet over only into an empty entry, so its first cycle waits for the Entry).
      until(() => PRODUCTION.every((r) => cycleCount[r] >= 1), MOTION ? 400 : 90, 'every production unit cycles after the reset');
    }, T(120_000));
  });

  // ── 4. Virtual commissioning ─────────────────────────────────────────────

  if (has('commissioning')) describe('plan-539 — commissioning (a PLC connected)', () => {
    if (ver.motion) describe('plan-2338 — repeated CONNECT values', () => {
      /** Same model collector as Fill; plant outputs are excluded by writer, never by name. */
      function repeatedController(includeMotionEnable = false) {
        const outputs = collectModelPlcSignals(viewer).filter(s => s.type.startsWith('PLCOutput'));
        const internal = collectPlantInternalSignals(viewer);
        const mapped = outputs.filter(s => !s.plantInternalWriter);
        const batch: Record<string, boolean | number> = Object.fromEntries(mapped.map(s =>
          [s.name, s.type === 'PLCOutputBool' ? false : Number(store().get(s.name))]));
        expect(Object.keys(batch).sort()).toEqual(outputs
          .filter(s => !internal.has(s.name)).map(s => s.name).sort());
        expect(batch).not.toHaveProperty('SIM_MotionEnable');
        expect(batch).toHaveProperty('SIM_AutoRelease', false);
        expect(batch).toHaveProperty('SIM_FaultLatch', false);
        if (includeMotionEnable) batch.SIM_MotionEnable = false; // negative control: old mapping bug
        const writer = createSignalWriter(viewer.signalStore!, `interface:${TEST_PLC}`, 'interface');
        const belts = new Map<string, { value: number; vel: number }>();
        viewer.connectionMode.interfaceConnected(TEST_PLC);
        controllerTick = () => {
          for (const [sp, b] of belts) { b.value += b.vel * DT; batch[sp] = b.value; }
        };
        controllerFlush = () => {
          // base-industrial-interface.onFixedUpdatePre: takeover first, then one incoming batch.
          // Plant LogicSteps run in earlyTick, before this PRE phase and drive consumption.
          viewer.connectionMode.interfaceWrites(TEST_PLC, Object.keys(batch));
          writer.setMany(batch);
        };
        tick(DT * 2);
        expect(viewer.connectionState).toBe('Connected');
        return {
          batch,
          belt(name: string): void {
            const b = beltAxis(name);
            belts.set(`${name}_SetPos`, { value: drive(name).currentPosition, vel: b.speed });
          },
          axis(name: string, to: 'home' | 'work'): void {
            const a = servoAxis(name);
            batch[`${a.prefix}_SetPos`] = a[to];
          },
        };
      }

      it('detects the actual V2 plant writers and excludes virtual PLC outputs and the retired FG03 root', () => {
        const internal = collectPlantInternalSignals(viewer);
        expect(Object.fromEntries(internal)).toEqual({
          SIM_MotionEnable: { writer: 'Logic_Plant_Safety/SF01_Off' },
          SIM_PartFeed_Spawn: { writer: 'Logic_Plant_PartFeed/PF8_Spawn' },
          SIM_PartFeed_Pick: { writer: 'Logic_Plant_PartFeed/PF12_Pick' },
          SIM_PartFeed_Place: { writer: 'Logic_Plant_PartFeed/PF16_Place' },
          SIM_FG05_CapSpawn: { writer: 'Logic_Plant_CapBunker/CB3_Spawn' },
          SIM_FG05_GripPick: { writer: 'Logic_Plant_FG05Grip/FG3_Pick' },
          SIM_CapRemoval_Pick: { writer: 'Logic_Plant_CapRemoval/CR2_Pick' },
          SIM_CapRemoval_Place: { writer: 'Logic_Plant_CapRemoval/CR5_Place' },
          SIM_ValveRemoval_Pick: { writer: 'Logic_Plant_ValveRemoval/VR3_Pick' },
          SIM_ValveRemoval_Place: { writer: 'Logic_Plant_ValveRemoval/VR7_Place' },
        });
        const outputs = collectModelPlcSignals(viewer).filter(s => s.type.startsWith('PLCOutput'));
        for (const name of internal.keys()) expect(outputs.some(s => s.name === name), name).toBe(true);
        for (const name of ['SIM_AutoRelease', 'SIM_FaultLatch', ...PRODUCTION.map(r => `SIM_Parked_${r}`)]) {
          expect(internal.has(name), name).toBe(false);
        }
        // The real V2 retired this root; no SIM_FG03_* output is plant-written while connected.
        const retired = viewer.scene.getObjectByName('Logic_Plant_FG03Turn')?.userData.realvirtual;
        expect(retired?.LogicStep_SerialContainer?.Active).toBe('Never');
        expect(outputs.some(s => s.name === 'SIM_FG03_Grip1Pick')).toBe(true);
        expect([...internal.keys()].filter(name => name.startsWith('SIM_FG03_'))).toEqual([]);
      }, T(30_000));

      it('keeps plant motion enabled through repeated controller batches, E-stop, simulation return and reconnect', async () => {
        await restart();
        tick(1);
        for (let connection = 0; connection < 2; connection++) {
          const controller = repeatedController();
          controller.batch.SIM_AutoRelease = true;
          controller.batch.SignalTower_Green = true;
          controller.belt('Belt_Main');
          controller.axis('FG04_AxisZ', 'work');
          const before = drive('Belt_Main').currentPosition;
          tick(0.5, () => expect(sig('SIM_MotionEnable'), 'plant safety owns enable on every tick').toBe(true));
          expect(driven('Belt_Main')).toBe(true);
          expect(drive('Belt_Main').currentPosition).toBeGreaterThan(before);
          expect(sig('FG04_Y_AxisZ_InWork')).toBe(true);
          expect(sig('SIM_AutoRelease')).toBe(true);
          expect(sig('SignalTower_Green')).toBe(true);
          expectPlcHealthy('external takeover');

          setSig('i_SS_ESTOP2', false);
          tick(0.1);
          expect(sig('SIM_MotionEnable')).toBe(false);
          const held = snapshotDrives();
          controller.axis('FG04_AxisZ', 'home');
          tick(0.5, () => expect(sig('SIM_MotionEnable')).toBe(false));
          expect(movedSince(held), 'axes hold despite repeated changing setpoints').toEqual([]);
          expect(idle('Belt_Main')).toBe(true);

          setSig('i_SS_ESTOP2', true);
          tick(0.5, () => expect(sig('SIM_MotionEnable')).toBe(true));
          expect(driven('Belt_Main')).toBe(true);
          expect(drive('Belt_Main').currentPosition).toBeGreaterThan(held.get('Belt_Main')!);
          expect(sig('FG04_Y_AxisZ_InHome')).toBe(true);

          await restart(); // stops incoming batches, disconnects, then cold-resets the station
          expect(sig('SIM_MotionEnable')).toBe(true);
          until(() => PRODUCTION.every(r => cycleCount[r] >= 1), 400, 'virtual PLC runs every unit after disconnect');
          expect(sig('SIM_AutoRelease')).toBe(true);
          expectPlcHealthy('simulation after disconnect');
        }
      }, T(120_000));

      it('negative control: repeatedly mapping FALSE onto plant motion enable stops the axes', async () => {
        await restart();
        tick(1);
        const controller = repeatedController(true);
        controller.belt('Belt_Main');
        controller.axis('FG04_AxisZ', 'work');
        tick(0.1); // let the plant safety transition settle before sampling the held axes
        expect(sig('SIM_MotionEnable')).toBe(false);
        const held = snapshotDrives();
        tick(1, () => expect(sig('SIM_MotionEnable'), 'old mapping overwrites plant enable').toBe(false));
        expect(movedSince(held)).toEqual([]);
        expect(idle('Belt_Main')).toBe(true);
        expect(sig('FG04_Y_AxisZ_InWork')).toBe(false);
      }, T(30_000));
    });

    /** Outputs written by the virtual PLC (must fall back to false on connect). */
    // V2: the belt Plus signals are no longer written (the MC owns the belts); the belts' fall-back
    // is observed as motion instead (the ST powers the axes off on take-over).
    const PLC_OUTPUTS = ['SIM_AutoRelease', 'SignalTower_Green', 'BT4_AutoLight', 'BT1_ControlLight',
      ...(ver.motion ? [] : ['FG_TS_Transport01_M_Conveyor_Plus', 'FG_TS_Transport02_M_Conveyor_Plus']), 'FG05_M_Bunker', 'FG05_M_Conveyor'];

    /** A live PLC interface connects (it overrides the Simulation start mode). */
    function connect(): void {
      viewer.connectionMode.interfaceConnected(TEST_PLC);
      // F15b: an interface takes over with its first write to a model PLC output.
      viewer.connectionMode.interfaceWrites(TEST_PLC, ['FG_TS_Transport01_M_Conveyor_Plus']);
      tick(DT * 2);
    }
    afterAll(() => {
      unforceAll();
      // The interface goes away (the model stays in PLC), then the operator switches back to Simulation.
      viewer.connectionMode.interfaceDisconnected(TEST_PLC);
      viewer.connectionMode.setMode('Simulation');
    });

    it('connect: the PLC programs step aside, their outputs fall back to false and stay there, plant roots keep running', async () => {
      await restart();
      tick(30);
      expect(PLC_OUTPUTS.filter((s) => !s.startsWith('FG05') && !sig(s))).toEqual([]);
      connect();
      for (const r of roots()) {
        // Logic_Plant_FG03Turn is retired (Active Never): Gripper1 grips on its own signal since 2026-11.
        if (r.name.startsWith('Logic_Plant_') && r.name !== 'Logic_Plant_FG03Turn') {
          expect([StepState.Active, StepState.Waiting], r.name).toContain(r.state);
        }
      }
      expect(PLC_OUTPUTS.filter(sig)).toEqual([]);
      expect(sig('SIM_MotionEnable')).toBe(true);
      // The programs keep scanning but write nothing in PLC mode (RV_SimulationMode = FALSE).
      expectPlcHealthy('PLC mode');
      tick(3);
      expect(PLC_OUTPUTS.filter(sig), 'outputs after 3 s in PLC mode').toEqual([]);
    }, T(120_000));

    it('forced outputs drive the plant; the %I feedback follows (stopper, detect, exit, two-bit cylinder)', async () => {
      await restart();
      tick(30);
      connect();
      // The stations lift their pallet while they work; a two-bit lift keeps its position when the
      // outputs fall to false, so the connected PLC lowers it first (Detect sees only a lowered pallet).
      store().forceSignal('FG_TS_Index01_Y_Lift_HomePos', true);
      until(() => sig('FG_TS_Index01_Y_Lift_InHome'), 1, 'Index01 lift down after connect');
      until(() => sig('FG_TS_Index01_B_Detect') || sig('FG_TS_Stopper03_B_Detect'), 5, 'a pallet at Index01 or Stopper03');
      until(() => sig('FG_TS_Index01_Y_Stopper_InHome'), 0.5, 'Index01 stopper home after connect (outputs false → spring return)');
      forceBelt('Belt_Main', 1); // plan-570: main conveyor = Transport02
      if (!sig('FG_TS_Index01_B_Detect')) {
        store().forceSignal('FG_TS_Stopper03_Y_Stopper_WorkPos', true);
        until(() => sig('FG_TS_Stopper03_B_Exit'), 3, 'Stopper03 exit');
        store().forceSignal('FG_TS_Stopper03_Y_Stopper_WorkPos', false);
        until(() => sig('FG_TS_Index01_B_Detect'), 5, 'pallet at Index01');
      }
      // Room downstream: with the 300 mm index pitch a pallet released from Index01 into a queue
      // behind an occupied Index02 stops 130 mm on — still over the Index01 detect zone. The PLC
      // therefore lowers Index02 and opens its stopper too, so the released pallet can leave Index01.
      store().forceSignal('FG_TS_Index02_Y_Lift_HomePos', true);
      until(() => sig('FG_TS_Index02_Y_Lift_InHome'), 1, 'Index02 lift down');
      store().forceSignal('FG_TS_Index02_Y_Stopper_WorkPos', true);
      store().forceSignal('FG_TS_Index01_Y_Stopper_WorkPos', true);
      until(() => !sig('FG_TS_Index01_Y_Stopper_InHome'), 0.5, 'Index01 stopper leaves home');
      until(() => sig('FG_TS_Index01_B_Exit'), 3, 'Index01 exit sensor');
      until(() => !sig('FG_TS_Index01_B_Detect'), 3, 'Index01 free');
      store().forceSignal('FG_TS_Index01_Y_Stopper_WorkPos', false);
      until(() => sig('FG_TS_Index01_Y_Stopper_InHome'), 0.5, 'Index01 stopper home');
      forceAxis('FG04_AxisZ', 'work');
      until(() => sig('FG04_Y_AxisZ_InWork') && !sig('FG04_Y_AxisZ_InHome'), 1, 'FG04 Z in work');
      forceAxis('FG04_AxisZ', 'home');
      until(() => sig('FG04_Y_AxisZ_InHome') && !sig('FG04_Y_AxisZ_InWork'), 1, 'FG04 Z home');
      unforceAll();
    }, T(120_000));

    it('camera FG01 handshake (F10): ready, busy, valid/ok, NOK, trigger falling during busy, disable', async () => {
      await restart();
      connect();
      const c = 'FG01_P_Camera.';
      const force = (s: string, val: boolean) => store().forceSignal(`${c}${s}`, val);
      force('bTrigger', false);
      force('bEnable', true);
      until(() => sig(`${c}bReady`), 0.2, 'ready');
      force('bTrigger', true);
      until(() => sig(`${c}bBusy`), 0.1, 'busy');
      expect(sig(`${c}bReady`)).toBe(false);
      expect(sig(`${c}bResultValid`)).toBe(false);
      const busy = until(() => sig(`${c}bResultValid`), 1, 'valid');
      expect(busy).toBeGreaterThan(0.35);
      expect(sig(`${c}bBusy`)).toBe(false);
      expect(sig(`${c}bResultOk`)).toBe(true);
      tick(0.2); // the result holds while the trigger is high
      expect(sig(`${c}bResultValid`)).toBe(true);
      force('bTrigger', false);
      until(() => sig(`${c}bReady`) && !sig(`${c}bResultValid`), 0.2, 'back to ready');
      // NOK.
      store().forceSignal('SIM_FG01_ForceNOK', true);
      force('bTrigger', true);
      until(() => sig(`${c}bResultValid`), 1, 'valid (NOK)');
      expect(sig(`${c}bResultOk`)).toBe(false);
      force('bTrigger', false);
      store().forceSignal('SIM_FG01_ForceNOK', false);
      until(() => sig(`${c}bReady`), 0.2, 'ready after NOK');
      // Trigger falls during Busy: the camera finishes and returns to Ready by itself.
      force('bTrigger', true);
      until(() => sig(`${c}bBusy`), 0.1, 'busy 2');
      tick(0.1);
      force('bTrigger', false);
      until(() => !sig(`${c}bBusy`) && sig(`${c}bReady`), 1, 'ready after a trigger that fell during busy');
      expect(sig(`${c}bResultValid`)).toBe(false);
      // Disable at Ready → everything false.
      force('bEnable', false);
      until(() => !sig(`${c}bReady`), 0.2, 'disabled');
      expect([sig(`${c}bBusy`), sig(`${c}bResultValid`), sig(`${c}bResultOk`)]).toEqual([false, false, false]);
      // A rising trigger while disabled does nothing.
      force('bTrigger', true);
      tick(0.5);
      expect(sig(`${c}bBusy`)).toBe(false);
      unforceAll();
    }, T(120_000));

    it('connect while pallets wait at Stopper01/02 (return conveyor): forced stoppers release exactly one pallet each (lift driven by forcing)', async () => {
      await restart();
      tick(5);
      // plan-570: a pallet at Stopper02 (before Lift01), one queued at Stopper01, the lift empty.
      until(() => sig('FG_TS_Stopper01_B_Detect') && sig('FG_TS_Stopper02_B_Detect') && !sig('FG_TS_Lift01_B_Detect')
        && !sig('FG_TS_Lift01_B_Exit'), 120, 'pallets at Stopper01 and Stopper02, Lift01 empty');
      connect();
      tick(0.1);
      expect(sig('FG_TS_Stopper01_Y_Stopper_WorkPos') || sig('FG_TS_Stopper02_Y_Stopper_WorkPos'), 'virtual PLC stepped aside').toBe(false);
      // The real PLC (forced): return belt on, lift down, lift belt takes the pallet in.
      const f = (s: string, val: boolean) => store().forceSignal(s, val);
      forceBelt('Belt_Return', 1);
      forceAxis('Lift01', 'home');
      forceBelt('Belt_Lift01', 1);
      until(() => sig('FG_TS_Lift01_Y_Lift_InHome'), 10, 'Lift01 down');
      const onLift = () => mus().filter((m) => m.aabb.min.y < 0.6 && m.aabb.max.x < 2.75).length;
      f('FG_TS_Stopper02_Y_Stopper_WorkPos', true);
      until(() => sig('FG_TS_Stopper02_B_Exit'), 5, 'Stopper02 exit');
      until(() => sig('FG_TS_Lift01_B_Detect'), 10, 'pallet on Lift01');
      tick(2);
      expect(onLift(), 'exactly one pallet passed Stopper02 (SingleRelease)').toBe(1);
      f('FG_TS_Stopper02_Y_Stopper_WorkPos', false);
      until(() => sig('FG_TS_Stopper02_Y_Stopper_InHome'), 1, 'Stopper02 home');
      f('FG_TS_Stopper01_Y_Stopper_WorkPos', true);
      until(() => sig('FG_TS_Stopper01_B_Exit'), 5, 'Stopper01 exit');
      until(() => sig('FG_TS_Stopper02_B_Detect'), 10, 'separated pallet at Stopper02');
      tick(2);
      expect(onLift(), 'Stopper02 held the separated pallet').toBe(1);
      const failures: string[] = [];
      checkPlant(failures);
      expect(failures).toEqual([]);
      unforceAll();
    }, T(120_000));

    it('connect with the fault latch set: latch resets; the motion enable then follows the E-stop level', async () => {
      await restart();
      tick(10);
      press('BT8_ImmediateStop', 0.2);
      expect(sig('SIM_FaultLatch')).toBe(true);
      expect(sig('SIM_MotionEnable')).toBe(false);
      connect();
      tick(0.1);
      expect(sig('SIM_FaultLatch')).toBe(false);
      expect(sig('SIM_MotionEnable')).toBe(true);
      // E-stop pressed: all cylinders and motors hold even with forced PLC outputs.
      setSig('i_SS_ESTOP2', false);
      tick(0.1);
      expect(sig('SIM_MotionEnable')).toBe(false);
      const snap = snapshotDrives();
      forceBelt('Belt_Main', 1); // plan-570: main conveyor
      forceAxis('FG04_AxisZ', 'work');
      tick(2);
      expect(movedSince(snap)).toEqual([]);
      // Released: the outputs are followed again.
      setSig('i_SS_ESTOP2', true);
      tick(0.1);
      expect(sig('SIM_MotionEnable')).toBe(true);
      until(() => sig('FG04_Y_AxisZ_InWork'), 1.5, 'FG04 follows WorkPos after the E-stop');
      expect(driven('Belt_Main')).toBe(true);
      unforceAll();
    }, T(120_000));
  });
}); }
