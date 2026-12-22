// Verbatim copy of main before plan-2514 Phase 1, test-only reference for the unchanged fields. Do not edit.
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box3, Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import type { BodyPart } from '../../src/core/engine/rv-collision-bodies';
import { MARGIN_M, type CollisionBody, type RVCollisionManager } from '../../src/core/engine/rv-collision-manager';
import { createNarrowCounters, createNarrowWitness, partsOverlap, resetNarrowCounters } from '../../src/core/engine/rv-collision-narrowphase';
import { touchEpsFor } from '../../src/core/engine/rv-collision-tri-tri';

export interface PoseAxis {
  readonly node: Object3D;
  computePoseTransform(value: number, outPos: Vector3, outQuat: Quaternion): boolean;
}

export type PoseCheckResult =
  | { status: 'ok'; collided: boolean; pair?: { a: string; b: string; roles: [string, string] };
      minGapMm: number | null; minGapKind: 'box-lower-bound' | 'no-obstacles'; nearest?: { a: string; b: string };
      skippedOtherRobots: number; ms: number }
  | { status: 'notReady'; hint: string }
  | { status: 'noRole'; hint: string };

export const POSE_NO_ROLE_HINT = 'Assign collision roles with collision.watch and assignmentsJson '
  + '[{"path":"<robot>","role":"Robot"}]. Use one role per subtree, for example robot Robot, gripper Tool, cell frame Environment.';

/** A call epoch memoizes each parent chain without refreshing any scene matrix. */
class WorldReader {
  private readonly memo = new WeakMap<Object3D, { epoch: number; world: Matrix4 }>();
  private epoch = 0;
  private readonly axisIndex = new Map<Object3D, number>();
  private axes: readonly PoseAxis[] = [];
  private values: readonly number[] | null = null;
  private readonly pos = new Vector3();
  private readonly quat = new Quaternion();

  begin(axes: readonly PoseAxis[], values: readonly number[] | null): void {
    this.epoch++;
    this.axes = axes;
    this.values = values;
    this.axisIndex.clear();
    if (values) for (let i = 0; i < axes.length; i++) this.axisIndex.set(axes[i].node, i);
  }

  world(node: Object3D): Matrix4 {
    let entry = this.memo.get(node);
    if (!entry) { entry = { epoch: -1, world: new Matrix4() }; this.memo.set(node, entry); }
    if (entry.epoch === this.epoch) return entry.world;
    const out = entry.world;
    if (node.matrixWorldAutoUpdate === false) out.copy(node.matrixWorld);
    else {
      const index = this.axisIndex.get(node);
      if (index !== undefined && this.values && this.axes[index].computePoseTransform(this.values[index], this.pos, this.quat)) {
        out.compose(this.pos, this.quat, node.scale);
      } else if (node.matrixAutoUpdate) out.compose(node.position, node.quaternion, node.scale);
      else out.copy(node.matrix);
      if (node.parent) out.premultiply(this.world(node.parent));
    }
    entry.epoch = this.epoch;
    return out;
  }
}

const NO_AXES: readonly PoseAxis[] = [];
const NO_ROBOTS: readonly Object3D[] = [];
const reader = new WorldReader();

/** Fresh world transform, including frozen world matrices and manually managed locals. */
export function readWorldMatrix(node: Object3D, out = new Matrix4()): Matrix4 {
  reader.begin(NO_AXES, null);
  return out.copy(reader.world(node));
}

interface Shell {
  readonly part: BodyPart;
  readonly body: CollisionBody;
  readonly index: number;
  readonly view: BodyPart;
  readonly world: Float64Array;
  readonly box: Box3;
}
interface BodyProbe { readonly body: CollisionBody; readonly parts: Shell[]; readonly box: Box3 }

class ProbePool {
  constructor(readonly generation: number) {}
  readonly shells = new WeakMap<BodyPart, Shell>();
  readonly bodies = new WeakMap<CollisionBody, BodyProbe>();
  readonly candidateWorld = new WorldReader();
  readonly currentWorld = new WorldReader();
  readonly movers: BodyProbe[] = [];
  readonly counters: BodyProbe[] = [];
  readonly moved = new Set<CollisionBody>();
  readonly candidatesA: Shell[] = [];
  readonly candidatesB: Shell[] = [];
  readonly narrowCounters = createNarrowCounters();
  readonly witnessScratch = createNarrowWitness();
  lastA: Shell | null = null;
  lastB: Shell | null = null;
  readonly slot = new Matrix4();
  readonly pos = new Vector3();
  readonly quat = new Quaternion();
  readonly one = new Vector3(1, 1, 1);

  fill(body: CollisionBody, worlds: WorldReader): BodyProbe {
    let probe = this.bodies.get(body);
    if (!probe) { probe = { body, parts: [], box: new Box3() }; this.bodies.set(body, probe); }
    probe.parts.length = 0;
    probe.box.makeEmpty();
    for (let i = 0; i < body.parts.length; i++) {
      const part = body.parts[i];
      if (!part.visible) continue;
      let shell = this.shells.get(part);
      if (!shell) {
        const world = new Float64Array(16);
        const view = Object.create(part) as BodyPart;
        Object.defineProperty(view, 'world', { value: world });
        shell = { part, body, index: i, view, world, box: new Box3() };
        this.shells.set(part, shell);
      }
      const world = worlds.world(part.mesh);
      if (part.kind === 'mu-instance' && part.instance) {
        // MU accessors may share scratch: copy position before asking for rotation.
        this.pos.copy(part.instance.getPosition());
        this.quat.copy(part.instance.getQuaternion());
        this.slot.compose(this.pos, this.quat, this.one).premultiply(world);
        shell.world.set(this.slot.elements);
      } else shell.world.set(world.elements);
      fillBox(shell);
      probe.parts.push(shell);
      probe.box.union(shell.box);
    }
    return probe;
  }
}

const pools = new WeakMap<RVCollisionManager, ProbePool>();

function inside(node: Object3D, root: Object3D): boolean {
  for (let n: Object3D | null = node; n; n = n.parent) if (n === root) return true;
  return false;
}

function fillBox(shell: Shell): void {
  const b = shell.part.localBox, e = shell.world;
  const cx = (b[0] + b[3]) * 0.5, cy = (b[1] + b[4]) * 0.5, cz = (b[2] + b[5]) * 0.5;
  const hx = (b[3] - b[0]) * 0.5, hy = (b[4] - b[1]) * 0.5, hz = (b[5] - b[2]) * 0.5;
  const wx = e[0] * cx + e[4] * cy + e[8] * cz + e[12];
  const wy = e[1] * cx + e[5] * cy + e[9] * cz + e[13];
  const wz = e[2] * cx + e[6] * cy + e[10] * cz + e[14];
  const ex = Math.abs(e[0]) * hx + Math.abs(e[4]) * hy + Math.abs(e[8]) * hz;
  const ey = Math.abs(e[1]) * hx + Math.abs(e[5]) * hy + Math.abs(e[9]) * hz;
  const ez = Math.abs(e[2]) * hx + Math.abs(e[6]) * hy + Math.abs(e[10]) * hz;
  shell.box.min.set(wx - ex, wy - ey, wz - ez);
  shell.box.max.set(wx + ex, wy + ey, wz + ez);
}

function gap(a: Box3, b: Box3): number {
  const dx = Math.max(0, a.min.x - b.max.x, b.min.x - a.max.x);
  const dy = Math.max(0, a.min.y - b.max.y, b.min.y - a.max.y);
  const dz = Math.max(0, a.min.z - b.max.z, b.min.z - a.max.z);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function maxAbs(a: Box3, b: Box3): number {
  return Math.max(Math.abs(a.min.x), Math.abs(a.min.y), Math.abs(a.min.z), Math.abs(a.max.x), Math.abs(a.max.y), Math.abs(a.max.z),
    Math.abs(b.min.x), Math.abs(b.min.y), Math.abs(b.min.z), Math.abs(b.max.x), Math.abs(b.max.y), Math.abs(b.max.z));
}

/** Check a single private joint pose against the cell. Null values keep the current locals. */
export function checkPose(
  manager: RVCollisionManager, robotNode: Object3D, axes: readonly PoseAxis[], values: readonly number[] | null,
  otherRobotNodes: readonly Object3D[] = NO_ROBOTS,
): PoseCheckResult {
  const start = performance.now();
  let pool = pools.get(manager);
  if (pool && pool.generation !== manager.generation) { pools.delete(manager); pool = undefined; }
  if (manager.isDirty) return { status: 'notReady', hint: 'Collision bodies are built at the next simulation tick. Start the simulation with sim.playPause {paused:false}, let it run briefly, then check again.' };
  if (!pool) { pool = new ProbePool(manager.generation); pools.set(manager, pool); }
  pool.movers.length = pool.counters.length = pool.candidatesA.length = pool.candidatesB.length = 0;
  pool.moved.clear();
  pool.candidateWorld.begin(axes, values);
  pool.currentWorld.begin(NO_AXES, null);
  resetNarrowCounters(pool.narrowCounters);

  // The nearest enclosing role owns the arm's geometry even when the rig is below it.
  let enclosing: CollisionBody | undefined;
  for (const body of manager.bodies) {
    if (inside(robotNode, body.root) && (!enclosing || inside(body.root, enclosing.root))) enclosing = body;
    if (inside(body.root, robotNode)) pool.moved.add(body);
  }
  if (enclosing) pool.moved.add(enclosing);
  if (pool.moved.size === 0) return { status: 'noRole', hint: POSE_NO_ROLE_HINT };
  for (const body of pool.moved) pool.movers.push(pool.fill(body, pool.candidateWorld));

  let skippedOtherRobots = 0;
  for (const body of manager.bodies) {
    if (pool.moved.has(body) || !manager.isPairCandidate(body)) continue;
    if (otherRobotNodes.some(root => inside(body.root, root))) { skippedOtherRobots++; continue; }
    let nested = false;
    for (const mover of pool.moved) {
      if (body.ancestorBodies.has(mover) || mover.ancestorBodies.has(body)) { nested = true; break; }
    }
    if (!nested) pool.counters.push(pool.fill(body, pool.currentWorld));
  }

  let minimum = Infinity;
  let nearA: CollisionBody | undefined, nearB: CollisionBody | undefined;
  for (const mover of pool.movers) for (const counter of pool.counters) {
    if (mover.body.role === counter.body.role || manager.isIgnored(mover.body.role, counter.body.role)) continue;
    if (mover.box.isEmpty() || counter.box.isEmpty()) continue;
    const bodyGap = gap(mover.box, counter.box);
    if (bodyGap > 0 && bodyGap >= minimum) continue;
    for (const a of mover.parts) for (const b of counter.parts) {
      const distance = gap(a.box, b.box);
      if (distance < minimum) { minimum = distance; nearA = mover.body; nearB = counter.body; }
      if (distance === 0) { pool.candidatesA.push(a); pool.candidatesB.push(b); }
    }
  }

  const result: Extract<PoseCheckResult, { status: 'ok' }> = {
    status: 'ok', collided: false, minGapMm: minimum === Infinity ? null : minimum * 1000,
    minGapKind: minimum === Infinity ? 'no-obstacles' : 'box-lower-bound', skippedOtherRobots, ms: 0,
  };
  if (nearA && nearB) result.nearest = { a: nearA.label || nearA.key, b: nearB.label || nearB.key };
  // A probe owns its witness; the detector's temporal state is never borrowed.
  let witnessIndex = -1;
  for (let i = 0; i < pool.candidatesA.length; i++) {
    const a = pool.candidatesA[i], b = pool.candidatesB[i];
    if (a === pool.lastA && b === pool.lastB && a.body.parts[a.index] === a.part && b.body.parts[b.index] === b.part) {
      witnessIndex = i;
      break;
    }
  }
  for (let step = -1; step < pool.candidatesA.length; step++) {
    const i = step === -1 ? witnessIndex : step;
    if (i < 0 || (step >= 0 && i === witnessIndex)) continue;
    const a = pool.candidatesA[i], b = pool.candidatesB[i];
    pool.witnessScratch.valid = false;
    if (!partsOverlap(a.view, b.view, MARGIN_M, touchEpsFor(maxAbs(a.box, b.box)), pool.narrowCounters, pool.witnessScratch)) continue;
    pool.lastA = a; pool.lastB = b;
    result.collided = true;
    result.pair = { a: a.body.key, b: b.body.key, roles: [a.body.role, b.body.role] };
    break;
  }
  result.ms = performance.now() - start;
  return result;
}
