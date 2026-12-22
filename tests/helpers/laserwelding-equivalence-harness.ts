// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the bundled Laser Welding fixtures live in the Private project (plan-2331).
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * laserwelding-equivalence-harness.ts — plan-2324 Phase 3 (plan section 9):
 * the Motion model V2 behaves like V1.
 *
 * "Behaves like V1" (decision log) = the same step order per station, the same part flow, the same
 * end states/results and the same operating-mode reactions; the cycle time is NOT compared.
 * Both models run in commissioning mode over the same harness (real viewer, virtual PLC, 60 Hz
 * `_tickOnce`, the simulation loop paused so ONLY the test ticks):
 *
 * Runs only in the private build (imports `@rv-private`). Per-test wall-clock guard like the flow test.
 */

import { afterAll, beforeAll, beforeEach, describe } from 'vitest';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { getPlcRuntime } from '../../src/core/plc-control';
import { createTestViewer, type TestViewerHandle } from './create-test-viewer';
import type { RVViewer } from '../../src/core/rv-viewer';
import {
  SERVO_AXES, V1_MODEL, VERSIONS, eventGroup, gltfNodes, isConvertedCommand, plcSignalNames,
  type LaserweldingVersion, type ServoAxis,
} from './laserwelding-versions';

const DT = 1 / 60;
const TEST_PLC = 'test-plc';
const PRODUCTION = ['Lift01', 'Buffer02', 'Entry', 'Station01', 'Station02', 'Station03', 'Station04', 'Station05', 'Lift02'];
const PROGRAMS = ['Modes', 'Transport', ...PRODUCTION];
const NEXT_EVENTS = 10;
/** The first events after the restart both versions must share (concurrent chains may swap the rest). */
const NEXT_COMPARE = 6;

interface MULike { getName(): string; node?: { userData: { tag?: string } }; aabb: { min: { x: number; y: number; z: number } } }
interface DriveLike { name: string; currentPosition: number; currentSpeed: number }

/** Everything one version's recording run produced — compared in the last block. */
export interface Recording {
  groups: Record<string, string[]>;
  /** Per ST step chain (`<program>.<step variable>`): the ordered events of the signals only that chain uses. */
  chains: Record<string, string[]>;
  /**
   * Per chain: the cumulative event counts at every completed cycle of its production unit
   * (rising edge of `SIM_Parked_<program>`) — the interleaving-free record of "which steps ran".
   */
  cycles: Record<string, Record<string, number>[]>;
  rounds: number;
  /** Per servo axis: the next events of its station after BT6 + BT4 (E-stop scenario). */
  next: Record<string, string[]>;
  /** Per servo axis: the drive moved by this much (mm) in the tick after the E-stop was seen. */
  drift: Record<string, number>;
  /** `groups` / `chains` as they stood at the end of the three rounds: the later E-stop/reset scenarios keep appending. */
  roundGroups: Record<string, string[]>;
  roundChains: Record<string, string[]>;
}
export const recordings: Partial<Record<LaserweldingVersion['id'], Recording>> = {};

/** The signals whose edges are recorded (both versions write/derive them). */
let WATCH: string[] = [];
/** Signal -> the one ST step chain (`<program>.<step variable>`) that uses it; shared signals are absent. */
let CHAIN_OF = new Map<string, string>();

/**
 * The step chains of the station ST (V1 sources, same chains in V2): every `CASE <var> OF ... END_CASE`
 * of a PROGRAM is one chain; the signals it mentions are its own events. A station's chains run in
 * parallel (a gripper closes while an axis travels), so their relative order depends on the travel
 * times — within ONE chain the order is fixed by the program and must be identical in V1 and V2.
 */
function chainsOf(nodes: readonly { extras?: { realvirtual?: Record<string, Record<string, unknown>> } }[], watched: readonly string[]): Map<string, string> {
  const users = new Map<string, Set<string>>();
  for (const n of nodes) {
    const code = n.extras?.realvirtual?.PLCProgram?.Code;
    if (typeof code !== 'string') continue;
    const program = /PROGRAM\s+(\w+)/.exec(code)?.[1] ?? '?';
    for (const m of code.matchAll(/CASE\s+(\w+)\s+OF([\s\S]*?)END_CASE/g)) {
      const chain = `${program}.${m[1]}`;
      const idents = new Set(m[2].match(/[A-Za-z_][A-Za-z0-9_.]*/g) ?? []);
      for (const w of watched) if (idents.has(w)) (users.get(w) ?? users.set(w, new Set()).get(w)!).add(chain);
    }
  }
  const out = new Map<string, string>();
  for (const [signal, chains] of users) if (chains.size === 1) out.set(signal, [...chains][0]);
  return out;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function createEquivalenceContext(ver: LaserweldingVersion) {
  /** V2 runs longer: the Motion model's cycle time does not matter, only the flow. */
  const T = (ms: number): number => (ver.motion ? ms * 3 : ms);
  const rec: Recording = { groups: {}, chains: {}, cycles: {}, rounds: 0, next: {}, drift: {}, roundGroups: {}, roundChains: {} };
  recordings[ver.id] = rec;

  let handle: TestViewerHandle;
  let viewer: RVViewer;
  let plc: PlcPlugin;
  let simTime = 0;
  let deadline = Infinity;
  let testStartedAt = 0;
  let testTimeout = 120_000;
  let testName = '';
  let budgetTicks = 0;
  const lastValue = new Map<string, boolean>();
  /**
   * `cycles` (and the copies `roundChains` / `roundGroups`) describe the three rounds only. Until 2026-11-12 they kept growing through the
   * later scenarios of this block (freshLoad, E-stop, reset, V2 take-over), whose reloads park the station
   * chains without a cycle of work, and V1 and V2 run different scenario sets — so the "after cycle k"
   * comparison drifted by the scenarios, not by the flow (trace: three rounds alone = 41 Station01 cycles,
   * exactly one gripper close and one laser mark per cycle in V1 and in V2).
   */
  let recordingRounds = false;

  const v = (): any => viewer as any;
  const store = (): any => v().signalStore;
  const sig = (name: string): boolean => store().get(name) === true;
  const setSig = (name: string, value: boolean): void => store().set(name, value);
  const mus = (): MULike[] => v().transportManager.mus as MULike[];
  // Pallets carry the node tag `Pallet` since plan-2361 (MU data); parts carry Valve/Cap/Connector.
const pallets = (): MULike[] => mus().filter((m) => (m.node?.userData.tag ?? 'Pallet') === 'Pallet');
  const drives = (): DriveLike[] => v().drives as DriveLike[];
  /** The Lift drives share their node name with their PLC program (three.js dedups it to `<name>_1`). */
  const driveOf = (name: string): DriveLike => {
    const d = drives().find((x) => x.name === name) ?? drives().find((x) => x.name === `${name}_1`);
    if (!d) throw new Error(`drive ${name} missing`);
    return d;
  };

  // ── recorder ─────────────────────────────────────────────────────────────
  function primeRecorder(): void {
    lastValue.clear();
    for (const n of WATCH) lastValue.set(n, sig(n));
  }
  const cumulative: Record<string, Record<string, number>> = {};
  const parkedBefore: Record<string, boolean> = {};
  /** A production unit wraps its cycle (rising edge of SIM_Parked_<unit>): snapshot its chains' cumulative counts. */
  function sampleCycles(): void {
    if (!recordingRounds) return;
    for (const unit of PRODUCTION) {
      const parked = sig(`SIM_Parked_${unit}`);
      if (parked && parkedBefore[unit] === false) {
        for (const chain of Object.keys(cumulative)) {
          if (chain.startsWith(`${unit}.`)) (rec.cycles[chain] ??= []).push({ ...cumulative[chain] });
        }
      }
      parkedBefore[unit] = parked;
    }
  }
  /** Legs an axis has started since the recorder was primed: 'work' = left Home, 'home' = left Work. */
  const legStarts: Record<string, number> = {};
  function sample(): void {
    for (const n of WATCH) {
      const value = sig(n);
      if (lastValue.get(n) === value) continue;
      lastValue.set(n, value);
      (rec.groups[eventGroup(n)] ??= []).push(`${n}=${value ? 1 : 0}`);
      const chain = CHAIN_OF.get(n);
      if (chain) {
        (rec.chains[chain] ??= []).push(`${n}=${value ? 1 : 0}`);
        const cum = recordingRounds ? (cumulative[chain] ??= {}) : {};
        cum[`${n}=${value ? 1 : 0}`] = (cum[`${n}=${value ? 1 : 0}`] ?? 0) + 1;
      }
      if (!value) {
        const m = /^(.*)_(InHome|InWork)$/.exec(n);
        if (m && SERVO_AXES.some((a) => a.prefix === m[1])) legStarts[`${m[1]}:${m[2] === 'InHome' ? 'work' : 'home'}`] = (legStarts[`${m[1]}:${m[2] === 'InHome' ? 'work' : 'home'}`] ?? 0) + 1;
      }
    }
  }

  function tick(seconds: number, each?: () => void): void {
    const n = Math.max(1, Math.round(seconds / DT));
    for (let i = 0; i < n; i++) {
      if (budgetTicks++ % 60 === 0 && performance.now() > deadline) {
        throw new Error(`wall-clock budget exceeded: ${testName} ran ${((performance.now() - testStartedAt) / 1000).toFixed(1)} s, its timeout is ${testTimeout / 1000} s, at sim time ${simTime.toFixed(2)} s`);
      }
      v()._tickOnce(DT);
      viewer.scene.updateMatrixWorld();
      simTime += DT;
      sample();
      sampleCycles();
      each?.();
    }
  }
  function until(pred: () => boolean, max: number, what: string): number {
    const t0 = simTime;
    for (let i = 0; i < Math.round(max / DT); i++) {
      if (pred()) return simTime - t0;
      tick(DT);
    }
    if (pred()) return simTime - t0;
    throw new Error(`timeout after ${max} s: ${what}`);
  }
  function press(name: string, seconds = 0.5): void {
    setSig(name, true);
    tick(seconds);
    setSig(name, false);
  }
  function plcRunning(): void {
    const progs = getPlcRuntime()!.programs().filter((p) => PROGRAMS.includes(p.name));
    if (progs.length === PROGRAMS.length && progs.every((p) => p.state === 'running' && p.lastError === null)) return;
    throw new Error(`PLC programs not running: ${JSON.stringify(progs.map((p) => [p.name, p.state, p.lastError]))}`);
  }
  function connect(): void {
    viewer.connectionMode.interfaceConnected(TEST_PLC);
    viewer.connectionMode.interfaceWrites(TEST_PLC, ['FG05_M_Bunker']);
    tick(DT * 2);
  }

  /** Every drive that must hold during a fault (doors excluded). */
  const snapshotDrives = (): Map<string, number> =>
    new Map(drives().filter((d) => !/^Door_/.test(d.name)).map((d) => [d.name, d.currentPosition]));
  const movedSince = (snap: Map<string, number>): string[] =>
    [...snap].filter(([name, pos]) => Math.abs(driveOf(name).currentPosition - pos) > 1e-6).map(([name]) => name);

  /**
   * The axis is travelling in the given direction, clear of both end positions (30 % .. 70 % of the
   * stroke). `leg` = 'work' (out) or 'home' (back); undefined = either direction.
   */
  let lastPos = new Map<string, number>();
  function midStroke(a: ServoAxis, leg?: 'work' | 'home'): boolean {
    const lo = Math.min(a.home, a.work);
    const span = Math.abs(a.work - a.home);
    const p = driveOf(a.name).currentPosition;
    const prev = lastPos.get(a.name) ?? p;
    lastPos.set(a.name, p);
    const towardWork = Math.sign(a.work - a.home) * (p - prev) > 0;
    const towardHome = Math.sign(a.work - a.home) * (p - prev) < 0;
    const legOk = leg === undefined || (leg === 'work' ? towardWork : towardHome);
    return legOk && !sig(`${a.prefix}_InHome`) && !sig(`${a.prefix}_InWork`) && p > lo + 0.3 * span && p < lo + 0.7 * span;
  }

  /**
   * Load the model again: the pristine start state without the simulation reset (which is exercised by
   * its own test). Used by every E-stop scenario so that each starts at the same logical step.
   */
  async function freshLoad(): Promise<void> {
    store().unforceAll();
    for (const b of ['BT4_AutoStart', 'BT5_AutoStop', 'BT6_Ack', 'BT8_ImmediateStop', 'BT3_SingleStep', 'BT7_Reset']) setSig(b, false);
    // A lost connection HOLDS the model in PLC (rv-connection-mode.ts: connection loss keeps PLC); the
    // virtual PLC returns only when the operator switches back to Simulation. Both steps, as a user does them.
    viewer.connectionMode.interfaceDisconnected(TEST_PLC);
    viewer.connectionMode.setMode('Simulation');
    await viewer.loadModel(ver.model);
    await viewer.whenSceneReady();
    await plc.whenProgramsReady();
    plcRunning();
    viewer.scene.updateMatrixWorld();
    for (const k of Object.keys(legStarts)) delete legStarts[k];
    lastPos = new Map();
    primeRecorder();
  }

  beforeAll(async () => {
    if (WATCH.length === 0) {
      // The watched set from the V1 GLB: every PLC output both versions write + the camera results
      // + the end positions of the nine servo axes (V1: Drive_Cylinder feedback; V2: derived from the position).
      const nodes = gltfNodes(await (await fetch(V1_MODEL)).arrayBuffer());
      // The plant helper pulses (SIM_*Pick / Place / Spawn) are re-issued every scan until the plant has
      // done the part move — their edge COUNT follows the travel times, not the step sequence.
      const outputs = plcSignalNames(nodes, 'PLCOutputBool').filter((n) => !isConvertedCommand(n) && !/^SIM_.*(Pick|Place|Spawn)$/.test(n));
      const results = plcSignalNames(nodes, 'PLCInputBool').filter((n) => /Camera\.bResult(Ok|Valid)$/.test(n));
      const ends = SERVO_AXES.flatMap((a) => [`${a.prefix}_InHome`, `${a.prefix}_InWork`]);
      WATCH = [...new Set([...outputs, ...results, ...ends])].sort();
      CHAIN_OF = chainsOf(nodes, WATCH);
    }
    handle = await createTestViewer('webgl', ver.motion ? { desRunner: false } : undefined);
    viewer = handle.viewer;
    // Continuous commissioning; the motion components registered like features/plc.body.ts does.
    if (!viewer.modes.has('commissioning')) viewer.modes.register({ id: 'commissioning', label: 'Commissioning', runtime: 'simulation' });
    viewer.modes.setMode('commissioning');
    registerMotionComponents();
    registerPlcProgramComponent();
    plc = new PlcPlugin();
    viewer.use(plc, 'internal');
    // Only the test ticks: the simulation loop must not advance the plant between awaits.
    viewer.setSimulationPaused('plan-2324-equivalence', true);
    await viewer.loadModel(ver.model);
    await viewer.whenSceneReady();
    await plc.whenProgramsReady();
    plcRunning();
    for (const p of PROGRAMS) getPlcRuntime()!.program(p)!.setOnlineView?.(true);
    viewer.scene.updateMatrixWorld();
  }, T(240_000));

  afterAll(() => {
    store()?.unforceAll();
    // The interface goes away (the model stays in PLC), then the operator switches back to Simulation.
    viewer?.connectionMode.interfaceDisconnected(TEST_PLC);
    viewer?.connectionMode.setMode('Simulation');
    handle?.dispose();
  });

  // The wall-clock guard needs the per-test timeout: the synchronous tick loop blocks the browser
  // runner, which cannot enforce the timeout itself.
  beforeEach((ctx) => {
    testStartedAt = performance.now();
    testTimeout = ctx.task.timeout ?? 120_000;
    testName = ctx.task.name;
    deadline = testStartedAt + testTimeout;
    budgetTicks = 0;
  });

  return {
    ver, T, rec, v, store, sig, setSig, pallets, driveOf, tick, until, press, plcRunning, connect, snapshotDrives, movedSince, midStroke, freshLoad, primeRecorder, cumulative, parkedBefore, legStarts,
    get viewer() { return viewer; },
    get plc() { return plc; },
    get simTime() { return simTime; },
    get recordingRounds() { return recordingRounds; },
    set recordingRounds(value: boolean) { recordingRounds = value; },
  };
}

export type EquivalenceContext = ReturnType<typeof createEquivalenceContext>;

export function describeEquivalenceRecording(scenarios: (ctx: EquivalenceContext) => void): void {
  for (const ver of VERSIONS) describe(`plan-2324 equivalence recording ${ver.id}${ver.motion ? ' (Motion)' : ''}`, () => {
    scenarios(createEquivalenceContext(ver));
  });
}

// ── The comparison ───────────────────────────────────────────────────────

export const countOf = (seq: readonly string[]): Map<string, number> => {
  const m = new Map<string, number>();
  for (const e of seq) m.set(e, (m.get(e) ?? 0) + 1);
  return m;
};

/** Occurrence-keyed positions: the k-th `event` of a sequence is `event#k`. */
export function positions(seq: readonly string[]): Map<string, number> {
  const seen = new Map<string, number>();
  const out = new Map<string, number>();
  seq.forEach((e, i) => {
    const k = seen.get(e) ?? 0;
    seen.set(e, k + 1);
    out.set(`${e}#${k}`, i);
  });
  return out;
}

/**
 * Two ordered event sequences are EQUAL when they hold the same events (each edge as often, up to `tail`
 * occurrences one run has not reached at the cut-off) and every occurrence sits at the same place up to
 * `window` positions.
 */
export function sequenceDiffs(label: string, a: readonly string[], b: readonly string[], window: number, tail: number): { diffs: string[]; maxShift: number } {
  const diffs: string[] = [];
  const ca = countOf(a), cb = countOf(b);
  for (const e of new Set([...ca.keys(), ...cb.keys()])) {
    const x = ca.get(e) ?? 0, y = cb.get(e) ?? 0;
    if (Math.abs(x - y) > tail) diffs.push(`${label} ${e}: V1 ${x}x / V2 ${y}x`);
  }
  const pa = positions(a), pb = positions(b);
  let maxShift = 0;
  for (const [key, ia] of pa) {
    const ib = pb.get(key);
    if (ib === undefined) continue;
    const shift = Math.abs(ia - ib);
    maxShift = Math.max(maxShift, shift);
    if (shift > window && diffs.length < 12) diffs.push(`${label} ${key} at V1 ${ia} / V2 ${ib}`);
  }
  return { diffs, maxShift };
}

/**
 * Both runs are cut at the same point of the PALLET flow, not of every chain: the last cycle of a chain
 * may differ (5 % of its events, at least 6).
 */
export const tailOf = (n: number): number => Math.max(6, Math.ceil(n * 0.05));
export const TAIL = 6;
/**
 * Within one chain two events that happen in the same scan are sampled in signal-name order, and a
 * timer-based write may overtake a travelling axis' end-position edge in one version and not in the
 * other: a local swap is not a different step sequence. A step that is missing, extra or far moved is.
 */
export const WINDOW = 8;

/**
 * Chains whose steps run strictly one after the other: their event ORDER is fixed by the program and
 * must be the same in V1 and V2 (up to the local swaps above). The other chains fork inside the step
 * chain (a gripper closes while an axis travels, two axes at once), their branches drift against each
 * other by the travel times — for them the comparison is per completed cycle (below).
 */
export const SEQUENTIAL = ['Entry.Step', 'Lift01.S1', 'Lift01.Step', 'Modes.M_Core_Step', 'Modes.M_LampAuto_Step', 'Modes.M_LampFault_Step', 'Station02.Step'];


export { DT, TEST_PLC, PRODUCTION, NEXT_EVENTS, NEXT_COMPARE };
