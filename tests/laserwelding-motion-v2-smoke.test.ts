// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the bundled Laser Welding fixtures live in the Private project (plan-2331).
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Plan 2324 Phase 2: real viewer/PLC/transport harness, as in the V1 flow test.
// Continuous commissioning only: MC programs do not support DES or snapshots.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { getPlcRuntime } from '../src/core/plc-control';
import { getProblems } from '../src/core/hmi/problems-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';

const MODEL = '/private-assets/LaserWeldingAssemblyStation/LaserWeldingAssemblyStation-Motion.glb';
/** Drive node of Lift01 (three.js name dedup against the PLC program node `Lift01`). */
const LIFT01 = 'Lift01_1';
const DT = 1 / 60;
const PRODUCTION = ['Lift01', 'Buffer02', 'Entry', 'Station01', 'Station02', 'Station03', 'Station04', 'Station05', 'Lift02'];
const PROGRAMS = ['Modes', 'Transport', ...PRODUCTION];
interface Pallet {
  getName(): string;
  heldBy: string | null;
  node?: { userData: { tag?: string } };
  aabb: { min: { x: number; y: number }; max: { x: number; y: number } };
}
interface Drive { name: string; currentPosition: number }
let handle: TestViewerHandle;
let viewer: RVViewer;
let plc: PlcPlugin;
// The same internal stepping/transport inspection seam as laserwelding-station-flow.
const v = (): any => viewer as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const sig = (name: string): boolean => v().signalStore.get(name) === true;
const pos = (name: string): number => v().signalStore.get(name) as number;
// Pallets carry the node tag `Pallet` since plan-2361 (MU data); parts carry Valve/Cap/Connector.
const pallets = (): Pallet[] => (v().transportManager.mus as Pallet[]).filter((mu) => (mu.node?.userData.tag ?? 'Pallet') === 'Pallet');
const drive = (name: string): Drive => {
  const found = (v().drives as Drive[]).find((d) => d.name === name);
  if (!found) throw new Error(`Missing drive ${name}`);
  return found;
};

function expectHealthy(): void {
  const runtime = getPlcRuntime()!;
  const programs = runtime.programs().filter((program) => PROGRAMS.includes(program.name));
  expect(programs.map((program) => program.name).sort()).toEqual([...PROGRAMS].sort());
  for (const program of programs) {
    expect(program.lastError, `${program.name} error`).toBeNull();
    expect(program.state, `${program.name} state`).toBe('running');
  }
  expect(runtime.conflicts()).toEqual([]);
  // Binding/ownership Problems use decimal ErrorID; also catch their hex display.
  expect(getProblems().filter((problem) => problem.code === 'motion-configuration'
    || /16#800[15]|0x800[15]|32769|32773/i.test(`${problem.title} ${problem.detail}`))).toEqual([]);
}

beforeAll(async () => {
  handle = await createTestViewer('webgl', { desRunner: false });
  viewer = handle.viewer;
  if (!viewer.modes.has('commissioning')) viewer.modes.register({ id: 'commissioning', label: 'Commissioning', runtime: 'simulation' });
  viewer.modes.setMode('commissioning');
  // The live viewer registers these in features/plc.body.ts; the harness must too,
  // otherwise no MotionGroup is constructed and every AXIS_REF is refused as unbound.
  registerMotionComponents();
  registerPlcProgramComponent();
  plc = new PlcPlugin();
  viewer.use(plc, 'internal');
  await viewer.loadModel(MODEL);
  await viewer.whenSceneReady();
  await plc.whenProgramsReady();
  viewer.scene.updateMatrixWorld();
  expect(viewer.modes.activeMode).toBe('commissioning');
  expect(viewer.connectionState).toBe('Disconnected');
  expectHealthy();
}, 240_000);

afterAll(() => handle?.dispose());

describe('Laser Welding Motion V2 commissioning smoke (plan-2324)', () => {
  it('deploys without motion Problems, cycles Lift01 with a pallet, transports forward and completes a pallet round through stations 1–5', () => {
    const names = pallets().map((mu) => mu.getName()).sort();
    expect(names).toHaveLength(14);
    // Same first-round assertion as V1: every original pallet passes Stopper02
    // (the return queue directly before Lift01) at least once; identities survive.
    const passes = Object.fromEntries(names.map((name) => [name, 0]));
    const cycles = Object.fromEntries(PRODUCTION.map((name) => [name, 0]));
    const parked = Object.fromEntries(PRODUCTION.map((name) => [name, sig(`SIM_Parked_${name}`)]));
    let lastDetect = sig('FG_TS_Stopper02_B_Detect');
    let home = sig('FG_TS_Lift01_Y_Lift_InHome');
    let work = sig('FG_TS_Lift01_Y_Lift_InWork');
    const edges = { homeOn: 0, homeOff: 0, workOn: 0, workOff: 0 };
    const edgeTimes: Record<string, number[]> = { homeOn: [], homeOff: [], workOn: [], workOff: [] };
    let simTime = 0;
    let lowered = false;
    let returned = false;
    let load: { pallet: Pallet; bottom: number } | undefined;
    let carried = false;
    let forward = false;
    const mainStart = new Map<string, number>();
    const beltStart = pos('Belt_Main_SetPos');
    // V1 runs the lift belts backward (Conveyor_Minus) to hand a pallet over: the
    // signed-speed path (Phase 0 F0b) must move the lift belt negative in the real model.
    let liftBelt = pos('Belt_Lift01_SetPos');
    let liftBeltBackward = 0;
    expect(drive(LIFT01).currentPosition).toBeCloseTo(0, 6);
    const wallStart = performance.now();
    let complete = false;
    for (let scan = 0; scan < 600 / DT; scan++) {
      // The synchronous loop prevents Vitest's timeout firing; enforce a budget.
      if (scan % 60 === 0) {
        if (performance.now() - wallStart > 280_000) throw new Error(`Smoke wall-clock budget exceeded; passes=${JSON.stringify(passes)}, cycles=${JSON.stringify(cycles)}`);
        expectHealthy();
      }
      v()._tickOnce(DT);
      viewer.scene.updateMatrixWorld();
      simTime += DT;
      const nextLiftBelt = pos('Belt_Lift01_SetPos');
      if (nextLiftBelt < liftBelt) liftBeltBackward += liftBelt - nextLiftBelt;
      liftBelt = nextLiftBelt;
      for (const name of PRODUCTION) {
        const current = sig(`SIM_Parked_${name}`);
        if (current && !parked[name]) cycles[name]++;
        parked[name] = current;
      }
      const nextHome = sig('FG_TS_Lift01_Y_Lift_InHome');
      const nextWork = sig('FG_TS_Lift01_Y_Lift_InWork');
      if (nextHome && !home) {
        edges.homeOn++;
        if (edgeTimes.homeOn.length < 3) edgeTimes.homeOn.push(Number(simTime.toFixed(2)));
        // InHome window = PositionTolerance 0.5 mm around Home -350.
        expect(Math.abs(drive(LIFT01).currentPosition + 350)).toBeLessThanOrEqual(0.5 + 1e-6);
        lowered = true;
      }
      if (!nextHome && home) {
        edges.homeOff++;
        if (edgeTimes.homeOff.length < 3) edgeTimes.homeOff.push(Number(simTime.toFixed(2)));
      }
      if (nextWork && !work) {
        edges.workOn++;
        if (edgeTimes.workOn.length < 3) edgeTimes.workOn.push(Number(simTime.toFixed(2)));
        expect(Math.abs(drive(LIFT01).currentPosition)).toBeLessThanOrEqual(0.5 + 1e-6);
        if (lowered) returned = true;
        if (load && load.pallet.aabb.min.y - load.bottom > 0.34) carried = true;
      }
      if (!nextWork && work) {
        edges.workOff++;
        if (edgeTimes.workOff.length < 3) edgeTimes.workOff.push(Number(simTime.toFixed(2)));
      }
      home = nextHome; work = nextWork;
      if (home && sig('FG_TS_Lift01_B_Detect')) {
        const atLift = pallets().find((mu) => {
          const cx = (mu.aabb.min.x + mu.aabb.max.x) / 2;
          return cx > 2.363 && cx < 2.700 && mu.aabb.min.y < 0.6;
        });
        if (atLift) load = { pallet: atLift, bottom: atLift.aabb.min.y };
      }
      for (const mu of pallets()) {
        // Main conveyor between the lifts, above the return conveyor. Parts
        // have tags and were filtered out; index-lift motion cannot count as +X.
        if (mu.aabb.min.x > 2.7 && mu.aabb.max.x < 5.423 && mu.aabb.min.y > 0.88 && !mu.heldBy) {
          const start = mainStart.get(mu.getName());
          if (start === undefined) mainStart.set(mu.getName(), mu.aabb.max.x);
          else if (mu.aabb.max.x - start > 0.02) forward = true;
        }
      }
      const detect = sig('FG_TS_Stopper02_B_Detect');
      if (detect && !lastDetect) {
        const at = pallets().find((mu) => mu.aabb.min.y < 0.6 && Math.abs(mu.aabb.min.x - 2.745) < 0.03);
        if (at) passes[at.getName()]++;
      }
      lastDetect = detect;
      complete = Object.values(passes).every((count) => count >= 1)
        && Object.values(cycles).every((count) => count >= 1) && returned && carried && forward && liftBeltBackward > 300;
      if (complete) break;
    }
    expect(complete, `passes=${JSON.stringify(passes)}, cycles=${JSON.stringify(cycles)}, edges=${JSON.stringify(edges)}, lift returned=${returned}, carried=${carried}, belt forward=${forward}, lift belt backward=${liftBeltBackward.toFixed(0)} mm`).toBe(true);
    // Spike record (plan-2324 Phase 0/2): first edge times, belt travel, round time.
    console.log(`[v2-smoke] round complete at sim ${simTime.toFixed(1)} s; Lift01 edges ${JSON.stringify(edges)} first times ${JSON.stringify(edgeTimes)}; Belt_Main_SetPos ${beltStart.toFixed(0)} -> ${pos('Belt_Main_SetPos').toFixed(0)} mm; Belt_Lift01 backward travel ${liftBeltBackward.toFixed(0)} mm; cycles ${JSON.stringify(cycles)}`);
    for (const count of Object.values(edges)) expect(count).toBeGreaterThan(0);
    expect(pos('Belt_Main_SetPos')).toBeGreaterThan(beltStart + 20);
    expect(pallets().map((mu) => mu.getName()).sort()).toEqual(names);
    expectHealthy();
  }, 300_000);
});
