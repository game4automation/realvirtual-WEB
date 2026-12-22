// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * @rv-requires-private
 * plan-2380 Phase 2 (tests 9.2, browser part): LIN-LIN transition blending on the UR10e rig with the
 * real pro IK solver and the real WASM profile core, through the motion kernel.
 *
 * Row C in the binding version R3: every quantity (joint velocity, acceleration, jerk) over the
 * whole run <= max(1.0 x limit, maximum of the same run without a transition); in addition <= 1.0 in
 * the transition window wherever the approach cap can be formed (all but near-singular 500 mm/s).
 * Measure: derivatives over the path parameter (central differences of the IK, h = 2 mm) with s-dot
 * and s-ddot from the profile; jerk = change of the joint acceleration per step. Rows A, B, D and
 * accepted H cases, the acceptance time (< 10 ms) and the step time in the curve.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Quaternion, Scene, Vector3 } from 'three';
import { WasmIKSolver } from '@rv-private/ik-solver/rv-ik-solver-provider';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { ikSolverRegistry, type JointChainParams } from '../src/core/engine/rv-ik-solver';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { chainToPose } from '../src/core/engine/rv-robot-pose';
import { deriveSerialAxisChain, chainFromDerivation, chainGeometry, measureWristType, estimateOpwFromChain } from '../src/core/engine/rv-robot-rig';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { parentOfForRegistry } from '../src/core/engine/rv-kinematic-logical-parents';
import { refreshWorldMatrix } from '../src/core/engine/rv-world-matrix';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { smoothMotionRegistry, type MotionSnapshot } from '../src/core/engine/rv-smooth-motion-port';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { RVMotionKinematics, robotAxisConfiguration } from '@rv-private/plc/rv-motion-kinematics';
import { RVMotionKernel, type MotionKernelAxis, type MotionLimits } from '@rv-private/plc/rv-motion-kernel';
import { BLEND_CHECK_PER_STEP, BLEND_MAX_ACCEPT_SAMPLES, type MotionBlendSession } from '@rv-private/plc/rv-motion-blend';
import { WasmSmoothMotionProvider } from '@rv-private/smooth-motion/rv-smooth-motion-provider';

const GLB = '/private-assets/UR10e-Workcell/robot/UR10e.glb';
const POSES = '/private-assets/UR10e-Workcell/plc/poses-packing.json';
const TCP_ID = '5a2379f0-0000-4000-8000-000000002379';
const TOOL_M = 0.137;
const D2R = Math.PI / 180;
const AXES = ['shoulder_pan', 'shoulder_lift', 'elbow', 'wrist_1', 'wrist_2', 'wrist_3'];
const JV = 120, JA = 600, JJ = 6000;
const GROUP: MotionLimits = { velocity: 500, acceleration: 2000, deceleration: 2000, jerk: 20000 };
type RigNode = { name?: string; children?: number[]; translation?: number[]; extras?: { realvirtual?: Record<string, unknown> & { NodeId?: string } } };
type RigJson = { nodes: RigNode[]; scenes: { nodes: number[] }[]; scene?: number };

function edit(bytes: ArrayBuffer, fn: (json: RigJson) => void): ArrayBuffer {
  const view = new DataView(bytes), length = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length))) as RigJson;
  fn(json);
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const padded = (encoded.length + 3) & ~3, rest = new Uint8Array(bytes, 20 + length);
  const result = new Uint8Array(20 + padded + rest.length), header = new DataView(result.buffer);
  result.set(new Uint8Array(bytes, 0, 20)); header.setUint32(8, result.length, true); header.setUint32(12, padded, true);
  result.fill(32, 20, 20 + padded); result.set(encoded, 20); result.set(rest, 20 + padded);
  return result.buffer;
}
function withRig(bytes: ArrayBuffer, tcpAxis: number[] | null, fields: Record<string, unknown> = {}): ArrayBuffer {
  return edit(bytes, json => {
    const nodes = json.nodes, id = (node: RigNode) => node.extras!.realvirtual!.NodeId!;
    const axes = AXES.map(name => nodes.find(node => node.name === name)!);
    const tool0 = nodes.find(node => node.name === 'tool0')!;
    let tcpId = id(tool0);
    if (tcpAxis) {
      const index = nodes.length;
      nodes.push({ name: 'TCP137', translation: tcpAxis.map(a => a * TOOL_M), extras: { realvirtual: { NodeId: TCP_ID } } });
      (tool0.children ??= []).push(index); tcpId = TCP_ID;
    }
    const root = nodes[json.scenes[json.scene ?? 0].nodes[0]];
    root.extras ??= {}; root.extras.realvirtual ??= {};
    root.extras.realvirtual.RobotIK = {
      Axis: axes.map(node => ({ type: 'ComponentReference', componentType: 'Drive', address: `#${id(node)}` })),
      TCP: { address: `#${tcpId}` }, TcpOrientationSource: 'TcpNode', WristType: 'NonSpherical', ...fields,
    };
  });
}
let raw: ArrayBuffer, poses: Record<string, number[]>;
async function loadWith(data: ArrayBuffer) {
  ikSolverRegistry.resetLiveSolveClaims();
  const loaded = await loadBakedGLB(GLB, new Scene(), { data: data.slice(0) });
  const robots = loaded.registry.getAll<RVRobotIK>('RobotIK');
  const drives = loaded.registry.getAll<RVDrive>('Drive').map(entry => entry.instance);
  return { loaded, robot: robots[0].instance, drives };
}
async function buildRig() {
  const first = await loadWith(withRig(raw, null));
  chainFromDerivation(first.robot.node, deriveSerialAxisChain(first.robot.node, first.drives, parentOfForRegistry(first.loaded.registry)));
  applyAnglesToDrives(first.robot, poses.Home);
  const flange = first.robot.getTcpNode()!; refreshWorldMatrix(flange);
  const rotation = new Quaternion(); flange.matrixWorld.decompose(new Vector3(), rotation, new Vector3());
  let best: number[] = [0, 0, 1], bestDot = -2;
  for (const axis of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    const downDot = -new Vector3(...axis).applyQuaternion(rotation).y;
    if (downDot > bestDot) { bestDot = downDot; best = axis; }
  }
  const measured = await loadWith(withRig(raw, best));
  const measuredChain = chainFromDerivation(measured.robot.node,
    deriveSerialAxisChain(measured.robot.node, measured.drives, parentOfForRegistry(measured.loaded.registry)))!;
  expect(measureWristType(chainGeometry(measuredChain)).wristType).toBe('NonSpherical');
  const estimate = estimateOpwFromChain(measuredChain);
  const rig = await loadWith(withRig(raw, best, {
    ElbowInUnityX: estimate.params.elbowInUnityX, a1: estimate.params.a1, a2: estimate.params.a2, b: estimate.params.b,
    c1: estimate.params.c1, c2: estimate.params.c2, c3: estimate.params.c3, c4: estimate.params.c4,
    ToolOffset: { x: estimate.toolOffset[0], y: estimate.toolOffset[1], z: estimate.toolOffset[2] },
  }));
  return { ...rig, chain: rig.robot.getJointChain()! };
}

let chain: JointChainParams, kin: RVMotionKinematics, core: WasmSmoothMotionProvider, cfg: NonNullable<ReturnType<typeof robotAxisConfiguration>>;
let up: Vector3, dirA: Vector3, start: number[];
const report: Record<string, unknown> = {};
const log = (key: string, value: unknown) => { report[key] = value; console.info(`PLAN2380 ${key} ${JSON.stringify(value)}`); };
interface Limits { v: number[]; a: number[]; j: number[] }
const uniform = (): Limits => ({ v: Array(6).fill(JV), a: Array(6).fill(JA), j: Array(6).fill(JJ) });
const fk = (q: number[]) => { const t = chainFk(chain, q).tcp; return { pos: [...t.pos], quat: [...t.quat] }; };

interface World { kernel: RVMotionKernel; view: { snapshot: MotionSnapshot; axisPosition: Float64Array; profile: boolean; session: MotionBlendSession } }
function world(startJoints: number[], limits: Limits): World {
  smoothMotionRegistry.reset(); smoothMotionRegistry.register(core);
  const store = new SignalStore(), axes: MotionKernelAxis[] = [];
  for (let i = 0; i < 6; i++) {
    store.register(`J${i + 1}`, `Blend/J${i + 1}`, startJoints[i], 'PLCOutputFloat');
    axes.push({ setpoint: `J${i + 1}`, min: cfg.min[i], max: cfg.max[i], offset: 0, sign: 1, startValue: startJoints[i], variable: `J${i + 1}`, unit: 'deg' });
  }
  const kernel = new RVMotionKernel('blend-contract', axes, { velocity: JV, acceleration: JA, deceleration: JA, jerk: JJ }, store,
    store.createWriter('blend-contract', 'component'), undefined, () => 'local', [],
    { kinematics: kin, jointDynamics: { velocity: JV, acceleration: JA, jerk: JJ }, pathDefaults: GROUP, angularVelocity: 180,
      blendAxisLimits: { velocity: limits.v, acceleration: limits.a, jerk: limits.j } });
  kernel.enable();
  return { kernel, view: kernel as unknown as World['view'] };
}
/** Corner from a start joint vector: first leg horizontal along dirA, second turned by `turn` about up. */
function cornerPoses(startJoints: number[], turn: number, L1: number, L2: number, quats?: (q0: number[]) => [number[], number[]]) {
  const s = fk(startJoints), p0 = new Vector3(...s.pos);
  const u1 = dirA.clone().projectOnPlane(up).normalize();
  const c = p0.clone().addScaledVector(u1, L1 / 1000);
  const e = c.clone().addScaledVector(u1.clone().applyAxisAngle(up, turn * D2R), L2 / 1000);
  const [qc, qe] = quats ? quats(s.quat) : [s.quat, s.quat];
  return { corner: chainToPose(c.toArray(), qc), end: chainToPose(e.toArray(), qe) };
}
const turnAbout = (axis: number[]) => (q: number[], deg: number) =>
  new Quaternion(...q).multiply(new Quaternion().setFromAxisAngle(new Vector3(...axis), deg * D2R)).toArray();
interface Rec { s: number; v: number; a: number; q: number[]; pos: number[]; quat: number[]; open: boolean; piece: number; qd: number[]; qdd: number[]; qddd: number[];
  /** The step crossed a profile change (seam, new move): no profile jerk from the acceleration difference (review P3.2). */
  change?: boolean }
const P3 = [0, 0, 0], Q4 = [0, 0, 0, 1];
/**
 * Joint derivatives by path-parameter differences (h = 2 mm) and the chain rule, on the piece the
 * kernel drives at s, extrapolated analytically (the Phase 0 measure: a stencil never straddles a seam).
 */
function derivatives(w: World, out: { qd: number[]; qdd: number[]; qddd: number[] }, pathJerk: number): boolean {
  const s = w.view.snapshot.position, v = w.view.snapshot.velocity, a = w.view.snapshot.acceleration, h = 2;
  const q: Float64Array[] = [], piece = w.view.session.pieceAt(s);
  for (const k of [-2, -1, 0, 1, 2]) {
    w.view.session.samplePieceAt(piece, s + k * h, P3, Q4);
    const o = new Float64Array(6);
    if (!kin.solveChain(P3 as never, Q4 as never, w.view.axisPosition, o)) return false;
    q.push(o);
  }
  for (let i = 0; i < 6; i++) {
    const d1 = (q[3][i] - q[1][i]) / (2 * h), d2 = (q[3][i] - 2 * q[2][i] + q[1][i]) / (h * h);
    const d3 = (q[4][i] - 2 * q[3][i] + 2 * q[1][i] - q[0][i]) / (2 * h * h * h);
    out.qd[i] = d1 * v; out.qdd[i] = d2 * v * v + d1 * a;
    // Reference jerk (review P2.4): the chain rule to third order with the profile's own jerk over the step;
    // no difference of two IK-derived accelerations between steps (that one divides the solver noise by dt).
    out.qddd[i] = d3 * v * v * v + 3 * d2 * v * a + d1 * pathJerk;
  }
  return true;
}
function drive(w: World, corner: number[], end: number[], dt: number, transition: { velocity: number; d: number } | null,
  block: Partial<MotionLimits> = {}, commandAt: (w: World) => boolean = () => true): { recs: Rec[]; reason: string; vT: number; acceptMs: number[] } {
  const lim = { velocity: 0, acceleration: 0, deceleration: 0, jerk: 0, ...block };
  const ids = [w.kernel.moveLinearPose(corner, 1, { ...lim, bufferMode: 0 })];
  const recs: Rec[] = [], acceptMs: number[] = [];
  const second = () => {
    const t0 = performance.now();
    ids.push(w.kernel.moveLinearPose(end, 1, { ...lim, bufferMode: 1,
      ...(transition ? { transitionVelocity: transition.velocity, transitionMode: 3, transitionParameter: [transition.d, 0, 0, 0] } : {}) }));
    acceptMs.push(performance.now() - t0);
  };
  if (commandAt(w)) second();
  let reason = transition && ids.length === 2 ? w.view.session.decision.reason : 'none', vT = w.view.session.decision.vT;
  for (let n = 0; n < 40 / dt; n++) {
    w.kernel.step(dt);
    expect(w.kernel.errorId).toBe(0);
    if (ids.length === 1 && commandAt(w)) { second(); reason = transition ? w.view.session.decision.reason : 'none'; vT = w.view.session.decision.vT; }
    const rec: Rec = { s: w.view.snapshot.position, v: w.view.snapshot.velocity, a: w.view.snapshot.acceleration, q: Array.from(w.view.axisPosition),
      pos: [0, 0, 0], quat: [0, 0, 0, 1], open: w.view.session.active, piece: w.view.session.currentPiece, qd: Array(6).fill(0), qdd: Array(6).fill(0),
      qddd: Array(6).fill(0) };
    w.view.session.samplePose(rec.s, rec.pos, rec.quat);
    rec.pos = rec.pos.map(x => x * 1000);
    const prev = recs.at(-1);
    rec.change = !prev || prev.piece !== rec.piece || prev.open !== rec.open || rec.s < prev.s;
    expect(derivatives(w, rec, rec.change ? 0 : (rec.a - prev!.a) / dt)).toBe(true);
    recs.push(rec);
    if (ids.length === 2 && !w.view.profile && ids.every(id => !['pending', 'active'].includes(w.kernel.command(id)!.status))) break;
  }
  expect(ids.map(id => w.kernel.command(id)?.status)).toEqual(['done', 'done']);
  w.kernel.dispose();
  return { recs, reason, vT, acceptMs };
}
interface Ratio { v: number; a: number; j: number; jr: number }
function ratios(recs: Rec[], limits: Limits, dt: number, filter: (i: number) => boolean = () => true): Ratio {
  const out = { v: 0, a: 0, j: 0, jr: 0 };
  recs.forEach((r, i) => {
    if (!filter(i)) return;
    for (let x = 0; x < 6; x++) {
      out.v = Math.max(out.v, Math.abs(r.qd[x]) / limits.v[x]);
      out.a = Math.max(out.a, Math.abs(r.qdd[x]) / limits.a[x]);
      if (i > 0) out.j = Math.max(out.j, Math.abs(r.qdd[x] - recs[i - 1].qdd[x]) / dt / limits.j[x]);
      if (i > 0 && !r.change) out.jr = Math.max(out.jr, Math.abs(r.qddd[x]) / limits.j[x]);
    }
  });
  return out;
}
const seams = (recs: Rec[]) => recs.map((r, i) => i > 0 && (r.piece !== recs[i - 1].piece || r.open !== recs[i - 1].open) ? i : -1).filter(i => i >= 0);
const stops = (recs: Rec[]) => recs.slice(1, -1).some(r => Math.abs(r.v) < 1e-9);
const r4 = (o: Ratio) => ({ v: +o.v.toFixed(4), a: +o.a.toFixed(4), j: +o.j.toFixed(4), jr: +o.jr.toFixed(4) });

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const solver = new WasmIKSolver(); await solver.load(); ikSolverRegistry.register(solver);
  raw = await (await fetch(GLB)).arrayBuffer();
  poses = (await (await fetch(POSES)).json()).poses;
  const rig = await buildRig(); chain = rig.chain;
  cfg = robotAxisConfiguration(rig.robot, ['J1', 'J2', 'J3', 'J4', 'J5', 'J6'])!;
  kin = new RVMotionKinematics(rig.robot, rig.loaded.registry, cfg);
  core = new WasmSmoothMotionProvider(); expect(await core.load()).toBe(true);
  up = new Vector3(...fk(poses.AbovePick).pos).sub(new Vector3(...fk(poses.Pick).pos)).normalize();
  start = poses.AbovePick;
  dirA = new Vector3(...fk(poses.AboveSlot6).pos).sub(new Vector3(...fk(poses.AbovePick).pos));
}, 180_000);

describe('LIN-LIN transition on the UR10e rig (real IK, real profile core)', () => {
  it('C (R3): joint limits over the whole run vs the run without a transition, 51 cases', () => {
    const sing = [...start]; sing[4] = -4;
    const fixtures: { name: string; q: number[]; turn: number; L: number; L2?: number; v?: number; limits: Limits; capFormable: boolean;
      quats?: (q0: number[]) => [number[], number[]] }[] = [];
    for (const turn of [-30, -90, -150]) fixtures.push({ name: `base ${turn}`, q: start, turn, L: 300, limits: uniform(), capFormable: true });
    // Review fix P2.3: the short successor (10:1) of row A and the orientation cases of row B under R3 too.
    for (const turn of [-30, -90, -150]) fixtures.push({ name: `short ${turn} 300:30`, q: start, turn, L: 300, L2: 30, limits: uniform(), capFormable: true });
    const tz = turnAbout([0, 0, 1]), tx = turnAbout([1, 0, 0]);
    fixtures.push({ name: 'const->rot', q: start, turn: -90, L: 300, limits: uniform(), capFormable: true, quats: q => [q, tz(q, 30)] });
    fixtures.push({ name: 'rot->const', q: start, turn: -90, L: 300, limits: uniform(), capFormable: true, quats: q => [tz(q, 30), tz(q, 30)] });
    fixtures.push({ name: 'x->z', q: start, turn: -90, L: 300, limits: uniform(), capFormable: true, quats: q => [tx(q, 20), tz(tx(q, 20), 30)] });
    for (const v of [500, 250, 100, 50]) fixtures.push({ name: `sing v${v}`, q: sing, turn: -90, L: 150, v, limits: uniform(), capFormable: v !== 500 });
    for (const v of [500, 250, 150, 100]) {
      const l = uniform(); l.v[0] *= 0.25; l.a[0] *= 0.25; l.j[0] *= 0.25;
      fixtures.push({ name: `asym v${v}`, q: start, turn: -90, L: 300, v, limits: l, capFormable: true });
    }
    const rows: unknown[] = [], failures: string[] = [];
    for (const dt of [0.001, 0.004, 0.008]) for (const f of fixtures) {
      const { corner, end } = cornerPoses(f.q, f.turn, f.L, f.L2 ?? f.L, f.quats), block = f.v ? { velocity: f.v } : {};
      const blended = drive(world(f.q, f.limits), corner, end, dt, { velocity: 1, d: 30 }, block);
      const plain = drive(world(f.q, f.limits), corner, end, dt, null, block);
      const label = `${f.name} dt ${dt * 1000}`;
      expect(blended.reason, label).toBe('accepted');
      expect(stops(blended.recs), label).toBe(false);
      const all = ratios(blended.recs, f.limits, dt), none = ratios(plain.recs, f.limits, dt);
      const sm = seams(blended.recs), window = new Set<number>();
      for (let i = sm[0] - 2; i <= sm[sm.length - 1] + 2; i++) window.add(i);
      const atTransition = ratios(blended.recs, f.limits, dt, i => window.has(i));
      const outside = ratios(blended.recs, f.limits, dt, i => !window.has(i));
      const worstJ = blended.recs.reduce((best, r, i) => {
        if (i === 0) return best;
        let m = 0; for (let x = 0; x < 6; x++) m = Math.max(m, Math.abs(r.qdd[x] - blended.recs[i - 1].qdd[x]) / dt / f.limits.j[x]);
        return m > best.j ? { j: m, i, s: +r.s.toFixed(3), inWindow: window.has(i) } : best;
      }, { j: 0, i: -1, s: 0, inWindow: false });
      rows.push({ case: label, vT: +blended.vT.toFixed(2), all: r4(all), noTransition: r4(none), transition: r4(atTransition), outside: r4(outside),
        worstJ: { ...worstJ, j: +worstJ.j.toFixed(4) }, seams: sm, steps: blended.recs.length });
      // Jerk at dt 1 ms: the reference measure (third-order chain rule). The step difference of two
      // IK-derived accelerations carries the solver noise divided by dt; measured noise floor in the
      // record (`noTransition.j` at 1 ms is about twice its value at 4 ms on the same path).
      const keys = dt === 0.001 ? ['v', 'a', 'jr'] as const : ['v', 'a', 'j'] as const;
      for (const key of keys) {
        if (!(all[key] <= Math.max(1, none[key]) * (1 + 1e-6))) failures.push(`${label} ${key} R3 ${all[key]} vs ${none[key]}`);
        if (f.capFormable && !(atTransition[key] <= 1 + 1e-6)) failures.push(`${label} ${key} at the transition ${atTransition[key]}`);
      }
    }
    log('C', rows);
    expect(failures).toEqual([]);
  }, 900_000);

  it('A + B + D: seams continuous in TCP acceleration and angular velocity; through-velocity >= 20 %', () => {
    const rows: unknown[] = [];
    for (const dt of [0.001, 0.004, 0.008]) for (const turn of [-30, -90, -150]) for (const [L1, L2] of [[300, 300], [300, 30]]) {
      const { corner, end } = cornerPoses(start, turn, L1, L2);
      const r = drive(world(start, uniform()), corner, end, dt, { velocity: 1, d: 30 });
      const recs = r.recs, acc = (i: number) => [0, 1, 2].map(k => (recs[i + 1].pos[k] - 2 * recs[i].pos[k] + recs[i - 1].pos[k]) / (dt * dt));
      const jumps = seams(recs).map(i => {
        let m = 0;
        for (let k = Math.max(1, i - 2); k <= Math.min(recs.length - 3, i + 2); k++) {
          const a0 = acc(k), a1 = acc(k + 1); m = Math.max(m, Math.hypot(a1[0] - a0[0], a1[1] - a0[1], a1[2] - a0[2]));
        }
        return m / (GROUP.jerk * dt);
      });
      rows.push({ turn, L: `${L1}:${L2}`, dt: dt * 1000, vT: +r.vT.toFixed(2), seamAccJump: jumps.map(j => +j.toFixed(6)) });
      expect(jumps).toHaveLength(2);
      for (const j of jumps) expect(j).toBeLessThanOrEqual(1 + 1e-6);
      if (turn === -90 && L2 === 300) expect(r.vT / GROUP.velocity).toBeGreaterThanOrEqual(0.2);
    }
    // B: orientation turning on one side or both, different axes (commanded orientation; IK noise excluded).
    const tz = (q: number[], deg: number) => new Quaternion(...q).multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), deg * D2R)).toArray();
    const tx = (q: number[], deg: number) => new Quaternion(...q).multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), deg * D2R)).toArray();
    const s = fk(start), u1 = dirA.clone().projectOnPlane(up).normalize();
    const c = new Vector3(...s.pos).addScaledVector(u1, 0.3), e = c.clone().addScaledVector(u1.clone().applyAxisAngle(up, -90 * D2R), 0.3);
    const cases: Record<string, [number[], number[]]> = { 'const->rot': [s.quat, tz(s.quat, 30)], 'rot->const': [tz(s.quat, 30), tz(s.quat, 30)],
      'x->z': [tx(s.quat, 20), tz(tx(s.quat, 20), 30)] };
    const omegaRows: unknown[] = [];
    for (const dt of [0.001, 0.004, 0.008]) for (const [name, [qc, qe]] of Object.entries(cases)) {
      const r = drive(world(start, uniform()), chainToPose(c.toArray(), qc), chainToPose(e.toArray(), qe), dt, { velocity: 1, d: 30 });
      const recs = r.recs, omega = (i: number) => {
        const a = new Quaternion(...recs[i - 1].quat).invert().multiply(new Quaternion(...recs[i].quat));
        const n = Math.hypot(a.x, a.y, a.z), angle = 2 * Math.atan2(n, Math.abs(a.w)), f = n > 1e-15 ? angle / n * Math.sign(a.w || 1) : 2;
        return [a.x * f, a.y * f, a.z * f].map(v => v / dt / D2R);
      };
      const jumps = seams(recs).map(i => {
        let m = 0;
        for (let k = Math.max(1, i - 2); k <= Math.min(recs.length - 2, i + 2); k++) {
          const o0 = omega(k), o1 = omega(k + 1); m = Math.max(m, Math.hypot(o1[0] - o0[0], o1[1] - o0[1], o1[2] - o0[2]));
        }
        return m;
      });
      omegaRows.push({ name, dt: dt * 1000, reason: r.reason, seamOmegaJump: jumps.map(j => +j.toFixed(4)) });
      expect(r.reason).toBe('accepted');
      for (const j of jumps) expect(j, `${name} dt ${dt}`).toBeLessThanOrEqual(0.01 * 180);
    }
    log('AD', rows); log('B', omegaRows);
  }, 900_000);

  it('H: successor commanded during acceleration, cruise and gentle braking - accepted cases satisfy A and C', () => {
    const { corner, end } = cornerPoses(start, -90, 300, 300);
    const phases: [string, (w: World) => boolean, Partial<MotionLimits>][] = [
      ['acceleration', w => w.view.snapshot.acceleration > 100 && w.view.snapshot.velocity < 300, {}],
      ['cruise', w => Math.abs(w.view.snapshot.velocity - 500) < 1e-6, {}],
      ['braking (gentle predecessor)', w => w.view.snapshot.acceleration < -50 && w.view.snapshot.position > 170, { velocity: 300, acceleration: 300, deceleration: 300 }],
    ];
    const rows: unknown[] = [];
    for (const [name, at, block] of phases) {
      const r = drive(world(start, uniform()), corner, end, 0.004, { velocity: 1, d: 30 }, block, at);
      const plain = drive(world(start, uniform()), corner, end, 0.004, null, block, at);
      const all = ratios(r.recs, uniform(), 0.004), none = ratios(plain.recs, uniform(), 0.004);
      rows.push({ name, reason: r.reason, all: r4(all), noTransition: r4(none) });
      expect(r.reason, name).toBe('accepted');
      expect(stops(r.recs), name).toBe(false);
      for (const key of ['v', 'a', 'j'] as const) expect(all[key], `${name} ${key}`).toBeLessThanOrEqual(Math.max(1, none[key]) * (1 + 1e-6));
    }
    log('H', rows);
  }, 600_000);

  it('costs: acceptance within its IK-call budget; acceptance and step times logged', () => {
    const { corner, end } = cornerPoses(start, -90, 300, 300);
    const accept: number[] = [], curve: number[] = [], line: number[] = [], acceptanceSamples: number[] = [];
    let samples = 0;
    for (let round = 0; round < 6; round++) {
      const w = world(start, uniform());
      w.kernel.moveLinearPose(corner, 1, { velocity: 0, acceleration: 0, deceleration: 0, jerk: 0, bufferMode: 0 });
      const t0 = performance.now();
      w.kernel.moveLinearPose(end, 1, { velocity: 0, acceleration: 0, deceleration: 0, jerk: 0, bufferMode: 1, transitionVelocity: 1, transitionMode: 3, transitionParameter: [30, 0, 0, 0] });
      const ms = performance.now() - t0;
      expect(w.view.session.decision.reason).toBe('accepted');
      samples = w.view.session.decision.samples;
      expect(samples).toBeGreaterThan(0);
      expect(samples).toBeLessThanOrEqual(BLEND_MAX_ACCEPT_SAMPLES);
      acceptanceSamples.push(samples);
      // Same input in every round: the acceptance counts IK calls, so the count repeats exactly.
      expect(samples).toBe(acceptanceSamples[0]);
      if (round > 0) accept.push(ms);
      for (let n = 0; n < 5000 && w.view.profile; n++) {
        const inCurve = w.view.session.active && w.view.session.currentPiece === 1;
        const t = performance.now(); w.kernel.step(0.004); const stepMs = performance.now() - t;
        if (round > 0) (inCurve ? curve : line).push(stepMs);
      }
      w.kernel.dispose();
    }
    const stat = (a: number[]) => ({ n: a.length, mean: +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(4), max: +Math.max(...a).toFixed(4) });
    log('costs', { acceptMs: stat(accept), samples, curveStepMs: stat(curve), lineStepMs: stat(line) });
    // Times are logged, not asserted, because machine load changes wall-clock cost.
  }, 600_000);
});

// ─── plan-2380 Phase 3: PTP-PTP and mixed corners, the check ahead (tests 9.3, browser part) ───
interface JRec { s: number; v: number; a: number; q: number[]; open: boolean; piece: number; qd: number[]; qdd: number[]; qddd: number[]; change?: boolean }
const PTP0 = { velocity: 0, acceleration: 0, deceleration: 0, jerk: 0 };
/**
 * Joint derivatives on the piece the kernel drives at s (Phase 0 measure), third order with the profile jerk:
 * an axis piece (PTP line, joint curve) is evaluated exactly, a robot line by IK (h = 2 mm).
 */
function jointDerivatives(w: World, out: JRec, pathJerk: number): boolean {
  const session = w.view.session, s = w.view.snapshot.position, v = w.view.snapshot.velocity, a = w.view.snapshot.acceleration, h = 2;
  const piece = session.pieceAt(s), lin = session.pieceIsLin(piece), q: Float64Array[] = [];
  // Axis pieces are exact (no IK): a small stencil; robot lines carry IK noise: h = 2 mm (Phase 0).
  const hh = lin ? h : 0.05;
  for (const k of [-2, -1, 0, 1, 2]) {
    const o = new Float64Array(6);
    if (lin) {
      session.samplePieceAt(piece, s + k * hh, P3, Q4);
      if (!kin.solveChain(P3 as never, Q4 as never, w.view.axisPosition, o)) return false;
    } else session.sampleAxesPieceAt(piece, s + k * hh, o);
    q.push(o);
  }
  for (let i = 0; i < 6; i++) {
    const d1 = (q[3][i] - q[1][i]) / (2 * hh), d2 = (q[3][i] - 2 * q[2][i] + q[1][i]) / (hh * hh);
    const d3 = (q[4][i] - 2 * q[3][i] + 2 * q[1][i] - q[0][i]) / (2 * hh * hh * hh);
    out.qd[i] = d1 * v; out.qdd[i] = d2 * v * v + d1 * a; out.qddd[i] = d3 * v * v * v + 3 * d2 * v * a + d1 * pathJerk;
  }
  return true;
}
/** Run commands on a fresh world; `issue` returns the job ids (a later id may be issued from `after`). */
function driveJobs(w: World, issue: (k: RVMotionKernel) => number[], dt: number) {
  const ids = issue(w.kernel), decision = { ...w.view.session.decision }, recs: JRec[] = [];
  for (let n = 0; n < 60 / dt; n++) {
    w.kernel.step(dt);
    expect(w.kernel.errorId).toBe(0);
    const r: JRec = { s: w.view.snapshot.position, v: w.view.snapshot.velocity, a: w.view.snapshot.acceleration, q: Array.from(w.view.axisPosition),
      open: w.view.session.active, piece: w.view.session.currentPiece, qd: Array(6).fill(0), qdd: Array(6).fill(0), qddd: Array(6).fill(0) };
    // Profile jerk only within one profile section; a seam or a new move is checked on the joint states (raw seam jumps).
    const prev = recs.at(-1);
    r.change = !prev || prev.piece !== r.piece || prev.open !== r.open || r.s < prev.s;
    expect(jointDerivatives(w, r, r.change ? 0 : (r.a - prev!.a) / dt)).toBe(true);
    recs.push(r);
    if (!w.view.profile && ids.every(id => !['pending', 'active'].includes(w.kernel.command(id)!.status))) break;
  }
  const statuses = ids.map(id => w.kernel.command(id)?.status);
  w.kernel.dispose();
  return { recs, decision, statuses };
}
/** Ratios: v, a from the chain rule; j = step difference of the chain-rule acceleration; jr = third-order reference. */
function jRatios(recs: JRec[], limits: Limits, dt: number, filter: (i: number) => boolean = () => true) {
  const o = { v: 0, a: 0, j: 0, jr: 0 };
  recs.forEach((r, i) => {
    if (!filter(i) || i === 0) return;
    for (let x = 0; x < 6; x++) {
      o.v = Math.max(o.v, Math.abs(r.qd[x]) / limits.v[x]); o.a = Math.max(o.a, Math.abs(r.qdd[x]) / limits.a[x]);
      o.j = Math.max(o.j, Math.abs(r.qdd[x] - recs[i - 1].qdd[x]) / dt / limits.j[x]);
      if (!r.change) o.jr = Math.max(o.jr, Math.abs(r.qddd[x]) / limits.j[x]);
    }
  });
  return o;
}
function rawRatios(recs: JRec[], dt: number) {
  const o = { v: 0, a: 0, j: 0 };
  // The final standstill step snaps the end onto the commanded target (P3.2): a correction, not a motion sample.
  for (let i = 3; i < recs.length - 1; i++) for (let x = 0; x < 6; x++) {
    const q = (k: number) => recs[i - k].q[x];
    o.v = Math.max(o.v, Math.abs(q(0) - q(1)) / dt / JV); o.a = Math.max(o.a, Math.abs(q(0) - 2 * q(1) + q(2)) / (dt * dt) / JA);
    o.j = Math.max(o.j, Math.abs(q(0) - 3 * q(1) + 3 * q(2) - q(3)) / (dt * dt * dt) / JJ);
  }
  return o;
}
const jSeams = (recs: JRec[]) => recs.map((r, i) => i > 0 && (r.piece !== recs[i - 1].piece || r.open !== recs[i - 1].open) ? i : -1).filter(i => i >= 0);
const jStops = (recs: JRec[]) => recs.slice(1, -1).some(r => Math.abs(r.v) < 1e-9);
/** Max raw jump of the joint acceleration (set-point second differences) within +-2 steps of each seam, / (JointJerk dt). */
function rawSeamJumps(recs: JRec[], dt: number): number[] {
  const acc = (i: number, x: number) => (recs[i + 1].q[x] - 2 * recs[i].q[x] + recs[i - 1].q[x]) / (dt * dt);
  return jSeams(recs).map(i => {
    let m = 0;
    for (let k = Math.max(1, i - 2); k <= Math.min(recs.length - 3, i + 2); k++) for (let x = 0; x < 6; x++) m = Math.max(m, Math.abs(acc(k + 1, x) - acc(k, x)));
    return m / (JJ * dt);
  });
}
const ptpJobs = (k: RVMotionKernel, a: number[], b: number[], d: number | null) => [
  k.moveDirectAbsolute(a, 0, PTP0, 0),
  k.moveDirectAbsolute(b, 0, PTP0, 1, d === null ? {} : { transitionVelocity: 1, transitionMode: 3, transitionParameter: [d, 0, 0, 0] }),
];
/** Joints of a TCP pose reached by a straight line of `mm` from `from` along `dir`, orientation turned by `rotDeg` about tool z. */
function linEnd(from: number[], dir: Vector3, mm: number, rotDeg = 0): { joints: number[]; pose: number[] } {
  const f = fk(from), p = new Vector3(...f.pos).addScaledVector(dir, mm / 1000);
  const quat = new Quaternion(...f.quat).multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), rotDeg * D2R)).toArray();
  const out = new Float64Array(6);
  expect(kin.solveChain(p.toArray() as never, quat as never, from, out)).toBe(true);
  return { joints: Array.from(out), pose: chainToPose(p.toArray(), quat) };
}
const linJob = (k: RVMotionKernel, pose: number[], bufferMode: number, d: number | null) =>
  k.moveLinearPose(pose, 1, { ...PTP0, bufferMode, ...(d === null ? {} : { transitionVelocity: 1, transitionMode: 3, transitionParameter: [d, 0, 0, 0] }) });

describe('Phase 3: PTP-PTP and mixed transitions on the UR10e rig (real IK, real profile core)', () => {
  it('G: PTP-PTP with changing leading joint, 1:1 and 10:1 - seams, R3 against the run without a transition', () => {
    const rows: unknown[] = [], failures: string[] = [];
    for (const dt of [0.001, 0.004, 0.008]) for (const ratio of [1, 10]) {
      const C = [...start]; C[0] += 40; C[1] += 10;
      const E = [...C]; E[1] -= 40 / ratio; E[0] += 8 / ratio; E[3] += 10 / ratio;
      const b = driveJobs(world(start, uniform()), k => ptpJobs(k, C, E, 5), dt);
      const p = driveJobs(world(start, uniform()), k => ptpJobs(k, C, E, null), dt);
      const label = `1:${ratio} dt ${dt * 1000}`;
      expect(b.decision.reason, label).toBe('accepted');
      expect(jStops(b.recs), label).toBe(false);
      // PTP pieces carry no IK: velocity, acceleration and jerk from the set-point differences are exact (row G).
      const all = rawRatios(b.recs, dt), none = rawRatios(p.recs, dt), jumps = rawSeamJumps(b.recs, dt);
      rows.push({ label, vT: +b.decision.vT.toFixed(3), all, none, seamJump: jumps.map(j => +j.toFixed(6)) });
      // PTP pieces carry no IK: the raw set-point differences are exact at every dt.
      for (const j of jumps) if (!(j <= 1 + 1e-6)) failures.push(`${label} seam ${j}`);
      for (const key of ['v', 'a', 'j'] as const) if (!(all[key] <= Math.max(1, none[key]) * (1 + 1e-6))) failures.push(`${label} ${key} ${all[key]} vs ${none[key]}`);
    }
    log('G', rows);
    expect(failures).toEqual([]);
  }, 600_000);

  it('I: PTP-LIN, LIN-PTP (incl. rotation-dominated 20 mm / 60 deg) - seams and R3, jerk at 1 ms by the reference', () => {
    const u1 = dirA.clone().projectOnPlane(up).normalize(), u2 = u1.clone().applyAxisAngle(up, -90 * D2R);
    const rows: unknown[] = [], failures: string[] = [];
    type Fx = { name: string; jobs: (d: number | null) => (k: RVMotionKernel) => number[]; d: number };
    const C1 = [...start]; C1[0] += 25; C1[1] += 5;
    const lin200 = linEnd(C1, u2, 200), linRot = linEnd(C1, u2, 20, 60);
    const fixtures: Fx[] = [
      { name: 'PTP-LIN 200 mm', d: 30, jobs: d => k => [k.moveDirectAbsolute(C1, 0, PTP0, 0), linJob(k, lin200.pose, 1, d)] },
      { name: 'LIN-PTP 200 mm', d: 30, jobs: d => k => {
        return [linJob(k, linEnd(start, u2, 200).pose, 0, null), ...(() => { const e = linEnd(start, u2, 200).joints; e[0] -= 25; e[2] += 8;
          return [k.moveDirectAbsolute(e, 0, PTP0, 1, d === null ? {} : { transitionVelocity: 1, transitionMode: 3, transitionParameter: [d, 0, 0, 0] })]; })()];
      } },
      { name: 'PTP-LIN rot-dominated', d: 10, jobs: d => k => [k.moveDirectAbsolute(C1, 0, PTP0, 0), linJob(k, linRot.pose, 1, d)] },
      { name: 'LIN-PTP rot-dominated', d: 10, jobs: d => k => {
        const l = linEnd(start, u2, 20, 60), e = [...l.joints]; e[0] += 20; e[1] += 5;
        return [linJob(k, l.pose, 0, null), k.moveDirectAbsolute(e, 0, PTP0, 1, d === null ? {} : { transitionVelocity: 1, transitionMode: 3, transitionParameter: [d, 0, 0, 0] })];
      } },
    ];
    for (const dt of [0.001, 0.004, 0.008]) for (const f of fixtures) {
      const b = driveJobs(world(start, uniform()), f.jobs(f.d), dt), p = driveJobs(world(start, uniform()), f.jobs(null), dt);
      const label = `${f.name} dt ${dt * 1000}`;
      if (b.decision.reason !== 'accepted') { failures.push(`${label} ${JSON.stringify(b.decision)}`); continue; }
      expect(b.statuses, label).toEqual(['done', 'done']);
      expect(jStops(b.recs), label).toBe(false);
      const all = jRatios(b.recs, uniform(), dt), none = jRatios(p.recs, uniform(), dt), sm = jSeams(b.recs);
      const window = new Set<number>(); for (let i = sm[0] - 2; i <= sm[sm.length - 1] + 2; i++) window.add(i);
      const atTransition = jRatios(b.recs, uniform(), dt, i => window.has(i));
      // TCP angular velocity in the curve from the FK of the set-points (deg/s).
      let omegaCurve = 0;
      for (let i = 1; i < b.recs.length; i++) if (window.has(i)) {
        const q0 = new Quaternion(...fk(b.recs[i - 1].q).quat), q1 = new Quaternion(...fk(b.recs[i].q).quat);
        omegaCurve = Math.max(omegaCurve, 2 * Math.acos(Math.min(1, Math.abs(q0.dot(q1)))) / dt / D2R);
      }
      const keys = dt === 0.001 ? ['v', 'a', 'jr'] as const : ['v', 'a', 'j'] as const;
      rows.push({ label, vT: +b.decision.vT.toFixed(3), capAngular: b.decision.capAngular, samples: b.decision.samples,
        all: r4(all as Ratio), none: r4(none as Ratio), transition: r4(atTransition as Ratio), omegaCurve: +omegaCurve.toFixed(3) });
      for (const key of keys) {
        if (!(all[key] <= Math.max(1, none[key]) * (1 + 1e-6))) failures.push(`${label} ${key} R3 ${all[key]} vs ${none[key]}`);
        if (!(atTransition[key] <= 1 + 1e-6)) failures.push(`${label} ${key} at the transition ${atTransition[key]}`);
      }
      if (dt >= 0.004 && !(omegaCurve <= 180 * 1.01)) failures.push(`${label} AngularVelocity ${omegaCurve}`);
      if (!(b.decision.samples <= 300)) failures.push(`${label} IK calls ${b.decision.samples}`);
    }
    log('I', rows);
    expect(failures).toEqual([]);
  }, 900_000);

  it('costs: mixed acceptance, the check ahead per 4 ms step, IK per sample (extrapolated 10 m / 50 m, plan-2379 activation)', () => {
    const u2 = dirA.clone().projectOnPlane(up).normalize().applyAxisAngle(up, -90 * D2R);
    const C1 = [...start]; C1[0] += 25; C1[1] += 5;
    const lin = linEnd(C1, u2, 200);
    const accept: number[] = [], perIk: number[] = [], perStep: number[] = [], acceptanceSamples: number[] = [];
    let samples = 0;
    let counting = false, calls = 0;
    const solveChain = kin.solveChain.bind(kin);
    // world() hands this same kinematics object to the kernel and its blend session.
    const solveSpy = vi.spyOn(kin, 'solveChain').mockImplementation((...args) => {
      if (!counting) return solveChain(...args);
      calls++;
      const t0 = performance.now();
      const ok = solveChain(...args);
      perIk.push(performance.now() - t0);
      return ok;
    });
    const checkAhead = (w: World, dtStep: number) => {
      const session = w.view.session, decision = { reason: session.decision.reason, samples: session.decision.samples };
      expect(decision.reason).toBe('accepted');
      expect(session.checking).toBe(true);
      // Stay on the PTP predecessor: no set-point IK, seam, or new acceptance during the counted step.
      expect(session.currentPiece).toBe(0);
      expect(w.view.snapshot.duration - w.view.snapshot.elapsed).toBeGreaterThan(dtStep);
      calls = 0; counting = true;
      const t0 = performance.now();
      try { w.kernel.step(dtStep); } finally { counting = false; }
      const ms = performance.now() - t0;
      if (dtStep === 0.004) perStep.push(ms);
      expect(w.kernel.errorId).toBe(0);
      expect(session.currentPiece).toBe(0);
      expect({ reason: session.decision.reason, samples: session.decision.samples }).toEqual(decision);
      // 0.004 is BLEND_CHECK_STEP_S in rv-motion-blend.ts:59 (not exported).
      const budget = Math.max(BLEND_CHECK_PER_STEP, Math.ceil(BLEND_CHECK_PER_STEP * dtStep / 0.004));
      expect(calls).toBeLessThanOrEqual(budget);
      expect(calls).toBeGreaterThan(0);
    };
    try {
      for (let round = 0; round < 6; round++) {
        const w = world(start, uniform());
        try {
          w.kernel.moveDirectAbsolute(C1, 0, PTP0, 0);
          const t0 = performance.now(); linJob(w.kernel, lin.pose, 1, 30); const ms = performance.now() - t0;
          expect(w.view.session.decision.reason).toBe('accepted');
          samples = w.view.session.decision.samples;
          expect(samples).toBeGreaterThan(0);
          expect(samples).toBeLessThanOrEqual(BLEND_MAX_ACCEPT_SAMPLES);
          acceptanceSamples.push(samples);
          expect(samples).toBe(acceptanceSamples[0]);
          if (round > 0) accept.push(ms);
          checkAhead(w, 0.004);
        } finally { w.kernel.dispose(); }
      }
      const w = world(start, uniform());
      try {
        w.kernel.moveDirectAbsolute(C1, 0, PTP0, 0);
        linJob(w.kernel, lin.pose, 1, 30);
        checkAhead(w, 0.012);
      } finally { w.kernel.dispose(); }
    } finally { solveSpy.mockRestore(); }
    const stat = (a: number[]) => ({ n: a.length, mean: +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(4), max: +Math.max(...a).toFixed(4) });
    const ik = stat(perIk), step16 = stat(perStep.slice(5));
    log('costsP3', { mixedAcceptMs: stat(accept), mixedSamples: samples, ikMs: ik, checkAheadStepMs: step16,
      before: { rest10mInOneStepMs: +(1000 * ik.mean).toFixed(2), rest50m: 'refused (5000 > 2000 samples): no transition, PATH at activation' },
      plan2379Activation10mMs: +(1000 * ik.mean).toFixed(2) });
    // Times are logged, not asserted, because machine load changes wall-clock cost.
  }, 600_000);
});
