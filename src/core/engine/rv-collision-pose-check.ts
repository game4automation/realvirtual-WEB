// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box3, Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import type { BodyPart } from './rv-collision-bodies';
import { MARGIN_M, type CollisionBody, type RVCollisionManager } from './rv-collision-manager';
import { createNarrowCounters, createNarrowWitness, resetNarrowCounters } from './rv-collision-narrowphase';
import {
  beginKernelQuery, createKernelScope, endKernelQuery, overlapParts, releaseParts, releaseScope, requestCollisionKernel,
} from './rv-collision-kernel-port';
import { touchEpsFor } from './rv-collision-tri-tri';
import { toolTransformOf } from './rv-robot-tool-change-port';

export interface PoseAxis {
  readonly node: Object3D;
  readonly isRotary?: boolean;
  getAxis?(out?: Vector3): Vector3;
  computePoseTransform(value: number, outPos: Vector3, outQuat: Quaternion): boolean;
}

export type PoseCheckResult =
  | { status: 'ok'; collided: boolean; pair?: { a: string; b: string; roles: [string, string] };
      /** The hit pair was captured at the current simulation run's start. It remains a collision. */
      startContact?: true;
      minGapMm: number | null; minGapKind: 'box-lower-bound' | 'no-obstacles'; nearest?: { a: string; b: string };
      /** Body pair that produced minGapMovingMm; absent when that gap is null. */
      nearestMoving?: { a: string; b: string };
      minGapMovingMm: number | null; minGapMovingKind: 'box-lower-bound' | 'triangle-box-lower-bound' | 'no-obstacles';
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
    const tool = toolTransformOf(node);
    if (tool) {
      out.copy(tool.local);
      if (tool.parent) out.premultiply(this.world(tool.parent));
    } else if (node.matrixWorldAutoUpdate === false) out.copy(node.matrixWorld);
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

export const MOVING_GAP_MAX_TRIANGLES = 2000;

const movingGapStats = { clustersVisited: 0, clustersSkipped: 0, triBoxesTested: 0, triBoxesComputed: 0, pairsRefined: 0 };
let movingGapPreselection = true;
let movingGapPruning = true;
let movingGapMemo = true;
let movingGapEnabled = true;
let movingGapTiming = false;
const movingGapTimes = { checkPoseCalls: 0, checkPoseMs: 0, movingFlagMs: 0, pairCollectMs: 0, refineMs: 0, movingGapMs: 0 };
/** Test-only: time sections of checkPose (boundaries only, never inside loops). Default off: one boolean read per call. */
export function setMovingGapTiming(enabled: boolean): void { movingGapTiming = enabled; }
export function getMovingGapTimes() { return { ...movingGapTimes }; }
export function resetMovingGapTimes(): void {
  movingGapTimes.checkPoseCalls = movingGapTimes.checkPoseMs = movingGapTimes.movingFlagMs
    = movingGapTimes.pairCollectMs = movingGapTimes.refineMs = movingGapTimes.movingGapMs = 0;
}
/** Test-only, default on: false skips the moving-gap computation (minGapMovingMm null, 0 on collision) for cost measurement. */
export function setMovingGapEnabled(enabled: boolean): void { movingGapEnabled = enabled; }
const MOVING_GAP_MEMO_MAX_DOUBLES = 8 * 1024 * 1024 / Float64Array.BYTES_PER_ELEMENT;
const MOVING_GAP_MEMO_START_DOUBLES = 4096 * 6;
let movingGapMemoStart = MOVING_GAP_MEMO_START_DOUBLES;
let movingGapMemoCap = MOVING_GAP_MEMO_MAX_DOUBLES;
/** Test-only counters; callers receive a snapshot, never the hot-path record. */
export function getMovingGapStats() { return { ...movingGapStats }; }
export function resetMovingGapStats(): void {
  movingGapStats.clustersVisited = movingGapStats.clustersSkipped = movingGapStats.triBoxesTested
    = movingGapStats.triBoxesComputed = movingGapStats.pairsRefined = 0;
}
const radiiStats = { calls: 0, ms: 0 };
/** Test-only counter of capturePoseRadii calls and their total time in ms. */
export function getPoseRadiiStats() { return { ...radiiStats }; }
export function resetPoseRadiiStats(): void { radiiStats.calls = 0; radiiStats.ms = 0; }
/** Test-only comparison with the same triangle calculation without box preselection. */
export function setMovingGapPreselection(enabled: boolean): void { movingGapPreselection = enabled; }
/** Test-only reference: original pair order and per-pair infinity bound. */
export function setMovingGapPruning(enabled: boolean): void { movingGapPruning = enabled; }
/** Test-only reference: compute counter boxes separately for every moving pair. */
export function setMovingGapMemo(enabled: boolean): void { movingGapMemo = enabled; }
/** Test-only initial buffer size in doubles for pools created afterwards; null restores the default. */
export function setMovingGapMemoStart(n: number | null): void {
  movingGapMemoStart = n === null ? MOVING_GAP_MEMO_START_DOUBLES : Math.max(6, Math.floor(n));
}
/** Test-only cap in doubles; null restores the hard 8 MiB buffer limit. */
export function setMovingGapMemoCap(n: number | null): void {
  movingGapMemoCap = n === null ? MOVING_GAP_MEMO_MAX_DOUBLES
    : Math.max(0, Math.min(MOVING_GAP_MEMO_MAX_DOUBLES, Math.floor(n))) || 0;
}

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
  movingGapMemo: MovingGapMemoScratch | null;
  moving: boolean;
}
interface BodyProbe { readonly body: CollisionBody; readonly parts: Shell[]; readonly box: Box3 }

interface MovingPair {
  mover: number; counter: number; a: number; b: number; baseline: number; bodyGap: number; originalIndex: number;
}

function movingPairBefore(a: MovingPair, b: MovingPair): boolean {
  return a.baseline < b.baseline || (a.baseline === b.baseline && a.originalIndex < b.originalIndex);
}

/** Only numeric pair keys survive a call; records grow on demand and are overwritten before use. */
class MovingPairScratch {
  readonly entries: MovingPair[] = [];
  count = 0;

  add(mover: number, counter: number, a: number, b: number, baseline: number, bodyGap: number): void {
    const originalIndex = this.count++;
    let pair = this.entries[originalIndex];
    if (!pair) this.entries[originalIndex] = pair = { mover, counter, a, b, baseline, bodyGap, originalIndex };
    else { pair.mover = mover; pair.counter = counter; pair.a = a; pair.b = b; pair.baseline = baseline; pair.bodyGap = bodyGap; pair.originalIndex = originalIndex; }
  }

  private sift(root: number, end: number): void {
    const entries = this.entries, pair = entries[root];
    for (let child = root * 2 + 1; child < end; child = root * 2 + 1) {
      if (child + 1 < end && movingPairBefore(entries[child], entries[child + 1])) child++;
      if (!movingPairBefore(pair, entries[child])) break;
      entries[root] = entries[child];
      root = child;
    }
    entries[root] = pair;
  }

  sort(): void {
    // In-place heapsort allocates no temporary arrays and never reorders geometry.
    for (let root = Math.floor(this.count / 2) - 1; root >= 0; root--) this.sift(root, this.count);
    for (let end = this.count - 1; end > 0; end--) {
      const pair = this.entries[end];
      this.entries[end] = this.entries[0];
      this.entries[0] = pair;
      this.sift(0, end);
    }
  }
}

/** Per-Shell metadata indexed by the run's traversal ordinal, never by reordered indices. */
class MovingGapMemoScratch {
  stamps = new Uint32Array(0);
  offsets = new Int32Array(0);
  triangleCounts = new Uint32Array(0);
  computed = new Uint32Array(0);
  clusterReady = new Uint8Array(0);

  ensure(run: number): void {
    if (run < this.stamps.length) return;
    const size = Math.max(run + 1, this.stamps.length * 2, 16);
    const stamps = new Uint32Array(size), offsets = new Int32Array(size);
    const counts = new Uint32Array(size), computed = new Uint32Array(size), ready = new Uint8Array(size);
    stamps.set(this.stamps); offsets.set(this.offsets); counts.set(this.triangleCounts);
    computed.set(this.computed); ready.set(this.clusterReady);
    this.stamps = stamps; this.offsets = offsets; this.triangleCounts = counts;
    this.computed = computed; this.clusterReady = ready;
  }
}

class ProbePool {
  constructor(readonly generation: number, manager: RVCollisionManager) {
    this.unsubscribe = manager.onPartsReleased(parts => {
      if (parts === null) releaseScope(this.kernelScope);
      else releaseParts(this.kernelScope, this.viewsOf(parts));
    });
  }
  /** Translate only removed bodies' parts, without disturbing other cached views. */
  private *viewsOf(parts: readonly BodyPart[]): IterableIterator<BodyPart> {
    for (const part of parts) {
      const shell = this.shells.get(part);
      if (shell) yield shell.view;
    }
  }
  readonly kernelScope = createKernelScope('pose-probe-pool');
  readonly unsubscribe: () => void;
  readonly shells = new WeakMap<BodyPart, Shell>();
  readonly bodies = new WeakMap<CollisionBody, BodyProbe>();
  readonly candidateWorld = new WorldReader();
  readonly currentWorld = new WorldReader();
  readonly movers: BodyProbe[] = [];
  readonly counters: BodyProbe[] = [];
  readonly moved = new Set<CollisionBody>();
  readonly candidateProbes = new Map<CollisionBody, BodyProbe>();
  readonly skippedBodies = new Set<CollisionBody>();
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
  // Scratch capacity survives; stamps forbid reading boxes from an earlier call.
  readonly movingTriangleBox = new Box3();
  readonly movingClusterBox = new Box3();
  readonly movingClusterMatrix = new Matrix4();
  readonly movingVertex = new Vector3();
  readonly movingPairs = new MovingPairScratch();
  readonly movingGapMemos: MovingGapMemoScratch[] = [];
  // Triangle-box memo. Contents are valid within ONE checkPose call only: beginMovingGapMemo()
  // bumps the stamp at the start of every call and every read checks the stamp, so only the buffer
  // CAPACITY survives a call. No triangle boxes or spatial index are cached across calls (bake-picking rule 15).
  // The buffer starts small and grows at the start of a call to what the previous call asked for
  // (doubling, hard cap 8 MiB); a run that does not fit mid-call takes the uncached path. No allocation after warm-up.
  movingGapBoxes: Float64Array | null = null;
  movingGapStamp = 0;
  movingGapUsed = 0;
  movingGapNeed = 0;

  beginMovingGapMemo(): void {
    const need = Math.min(this.movingGapNeed, MOVING_GAP_MEMO_MAX_DOUBLES);
    let length = this.movingGapBoxes ? this.movingGapBoxes.length : movingGapMemoStart;
    while (length < need) length *= 2;
    length = Math.min(length, MOVING_GAP_MEMO_MAX_DOUBLES);
    if (!this.movingGapBoxes || this.movingGapBoxes.length < length) this.movingGapBoxes = new Float64Array(length);
    this.movingGapNeed = 0;
    this.movingGapStamp = (this.movingGapStamp + 1) >>> 0;
    if (this.movingGapStamp === 0) {
      for (const memo of this.movingGapMemos) memo.stamps.fill(0);
      this.movingGapStamp = 1;
    }
    this.movingGapUsed = 0;
  }

  candidateProbe(body: CollisionBody, axes: readonly PoseAxis[]): BodyProbe {
    let probe = this.candidateProbes.get(body);
    if (!probe) {
      probe = this.fill(body, this.candidateWorld);
      for (const shell of probe.parts) {
        shell.moving = false;
        for (const axis of axes) {
          if (inside(shell.part.mesh, axis.node)) { shell.moving = true; break; }
        }
      }
      this.candidateProbes.set(body, probe);
    }
    return probe;
  }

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
        shell = { part, body, index: i, view, world, box: new Box3(), movingGapMemo: null, moving: false };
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

/** Drop scratch and kernel references on reset, body rebuild or model teardown. */
export function resetPoseProbePool(manager: RVCollisionManager): void {
  const pool = pools.get(manager);
  if (!pool) return;
  pools.delete(manager);
  pool.unsubscribe();
  releaseScope(pool.kernelScope);
}

function inside(node: Object3D, root: Object3D): boolean {
  for (let n: Object3D | null = node; n;) {
    if (n === root) return true;
    const tool = toolTransformOf(n);
    n = tool ? tool.parent : n.parent;
  }
  return false;
}

function insideAny(node: Object3D, roots: readonly Object3D[]): boolean {
  for (const root of roots) if (inside(node, root)) return true;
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

/** Reserve one cluster box plus its triangles, or retain the uncached path for this run. */
function movingRunOffset(pool: ProbePool, counter: Shell, run: number, triangles: number): number {
  if (!movingGapMemo) return -1;
  let memo = counter.movingGapMemo;
  if (!memo) {
    counter.movingGapMemo = memo = new MovingGapMemoScratch();
    pool.movingGapMemos.push(memo);
  }
  memo.ensure(run);
  if (memo.stamps[run] === pool.movingGapStamp) return memo.offsets[run];
  const size = (triangles + 1) * 6;
  let offset = -1;
  pool.movingGapNeed += size;
  if (pool.movingGapUsed + size <= movingGapMemoCap && pool.movingGapUsed + size <= pool.movingGapBoxes!.length) {
    offset = pool.movingGapUsed;
    pool.movingGapUsed += size;
  }
  memo.stamps[run] = pool.movingGapStamp;
  memo.offsets[run] = offset;
  memo.triangleCounts[run] = triangles;
  memo.computed[run] = memo.clusterReady[run] = 0;
  return offset;
}

function storeMovingBox(boxes: Float64Array, offset: number, box: Box3): void {
  boxes[offset] = box.min.x; boxes[offset + 1] = box.min.y; boxes[offset + 2] = box.min.z;
  boxes[offset + 3] = box.max.x; boxes[offset + 4] = box.max.y; boxes[offset + 5] = box.max.z;
}

function loadMovingBox(boxes: Float64Array, offset: number, box: Box3): void {
  box.min.set(boxes[offset], boxes[offset + 1], boxes[offset + 2]);
  box.max.set(boxes[offset + 3], boxes[offset + 4], boxes[offset + 5]);
}

/** Test triangles in original order, extending the cached prefix only as far as needed. */
function movingRunGap(pool: ProbePool, moverBox: Box3, counter: Shell, start: number, end: number,
  minimum: number, stopAt: number, run: number, offset: number): number {
  const part = counter.part, e = counter.world, p = part.position;
  const box = pool.movingTriangleBox, vertex = pool.movingVertex;
  const memo = counter.movingGapMemo, boxes = pool.movingGapBoxes;
  for (let i = start; i < end; i += 3) {
    const triangle = (i - start) / 3, boxOffset = offset + 6 + triangle * 6;
    if (offset >= 0 && triangle < memo!.computed[run]) loadMovingBox(boxes!, boxOffset, box);
    else {
      box.makeEmpty();
      for (let k = 0; k < 3; k++) {
        const v = part.index ? part.index[i + k] : i + k;
        const x = p ? p[v * 3] : part.positionReader!.getX(v);
        const y = p ? p[v * 3 + 1] : part.positionReader!.getY(v);
        const z = p ? p[v * 3 + 2] : part.positionReader!.getZ(v);
        vertex.set(e[0] * x + e[4] * y + e[8] * z + e[12],
          e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]);
        box.expandByPoint(vertex);
      }
      movingGapStats.triBoxesComputed++;
      if (offset >= 0) {
        storeMovingBox(boxes!, boxOffset, box);
        memo!.computed[run] = triangle + 1;
      }
    }
    movingGapStats.triBoxesTested++;
    minimum = Math.min(minimum, gap(moverBox, box));
    if (minimum <= stopAt) break;
  }
  return minimum;
}

function movingRefinedGap(pool: ProbePool, mover: Shell, counter: Shell, baseline: number, pruneBound = Infinity, stopAt = 0): number {
  const part = counter.part, pick = part.pick;
  movingGapStats.pairsRefined++;
  // A part-box gap is a LOWER bound, so it cannot seed the triangle minimum.
  // Start the actual triangle minimum at infinity; the separate initial prune bound
  // may come from another pair and must never be returned as a tested distance.
  let minimum = Infinity;
  let skippedRun = false;
  let run = 0;
  if (pick) pool.movingClusterMatrix.fromArray(counter.world);
  for (let r = 0; r < part.intervalCount; r++) {
    const first = part.intervals[r * 2], last = part.intervals[r * 2 + 1];
    if (!pick) {
      const ordinal = run++, offset = movingRunOffset(pool, counter, ordinal, last - first + 1);
      minimum = movingRunGap(pool, mover.box, counter, first * 3, (last + 1) * 3, minimum, stopAt, ordinal, offset);
    } else for (let s = first; s <= last; s++) {
      const start = pick.segIndexStart[s], end = start + pick.segIndexCount[s];
      const firstCluster = pick.segFirstCluster[s], lastCluster = pick.segFirstCluster[s + 1];
      // Segment-only pick structures have no cluster mapping: use their segment boxes.
      const hasClusters = lastCluster > firstCluster;
      for (let c = hasClusters ? firstCluster : s; c < (hasClusters ? lastCluster : s + 1); c++) {
        // ChunkPickData clusters are consecutive clusterTris triangles inside one segment.
        const runStart = hasClusters ? start + (c - firstCluster) * pick.clusterTris * 3 : start;
        const runEnd = hasClusters ? Math.min(end, runStart + pick.clusterTris * 3) : end;
        const ordinal = run++, offset = movingRunOffset(pool, counter, ordinal, (runEnd - runStart) / 3);
        if (movingGapPreselection) {
          const box = pool.movingClusterBox;
          const memo = counter.movingGapMemo;
          if (offset >= 0 && memo!.clusterReady[ordinal]) loadMovingBox(pool.movingGapBoxes!, offset, box);
          else {
            const b = hasClusters ? pick.clusterBox : pick.segBox, o = c * 6;
            box.min.set(b[o], b[o + 1], b[o + 2]);
            box.max.set(b[o + 3], b[o + 4], b[o + 5]);
            box.applyMatrix4(pool.movingClusterMatrix);
            if (offset >= 0) {
              storeMovingBox(pool.movingGapBoxes!, offset, box);
              memo!.clusterReady[ordinal] = 1;
            }
          }
          movingGapStats.clustersVisited++;
          if (gap(mover.box, box) > Math.min(pruneBound, minimum)) {
            movingGapStats.clustersSkipped++;
            if (runStart < runEnd) skippedRun = true;
            continue;
          }
        }
        minimum = movingRunGap(pool, mover.box, counter, runStart, runEnd, minimum, stopAt, ordinal, offset);
        if (minimum <= stopAt) return baseline;
      }
    }
    if (minimum <= stopAt) return baseline;
  }
  // All skipped runs are strictly beyond the prune bound or an actual tested
  // minimum. Thus a result <= pruneBound is exact; an unresolved pair cannot tie.
  return minimum === Infinity ? (skippedRun ? Infinity : baseline) : Math.max(baseline, minimum);
}

/** Capture per-axis radii in metres at a hypothetical pose, without refreshing scene matrices.
 * Only moving role geometry below each rotary axis contributes; linear radii are zero.
 * The probe pool and all derived boxes are scratch for this call only. */
export function capturePoseRadii(
  manager: RVCollisionManager, robotNode: Object3D, axes: readonly PoseAxis[], values: readonly number[],
  otherRobotNodes: readonly Object3D[] = NO_ROBOTS,
): number[] | null {
  const started = performance.now();
  radiiStats.calls++;
  try { return captureRadii(manager, robotNode, axes, values, otherRobotNodes); }
  finally { radiiStats.ms += performance.now() - started; }
}

function captureRadii(
  manager: RVCollisionManager, robotNode: Object3D, axes: readonly PoseAxis[], values: readonly number[],
  _otherRobotNodes: readonly Object3D[] = NO_ROBOTS,
): number[] | null {
  if (manager.isDirty) return null;
  // The per-manager scratch pool of checkPose is reused; every call resets what it reads.
  let pool = pools.get(manager);
  if (pool && pool.generation !== manager.generation) { resetPoseProbePool(manager); pool = undefined; }
  if (!pool) { pool = new ProbePool(manager.generation, manager); pools.set(manager, pool); }
  pool.movers.length = 0;
  pool.moved.clear();
  pool.candidateWorld.begin(axes, values);
  // Match checkPose's nearest enclosing role and descendant role selection.
  let enclosing: CollisionBody | undefined;
  for (const body of manager.bodies) {
    if (inside(robotNode, body.root) && (!enclosing || inside(body.root, enclosing.root))) enclosing = body;
    if (inside(body.root, robotNode)) pool.moved.add(body);
  }
  if (enclosing) pool.moved.add(enclosing);
  if (pool.moved.size === 0) return null;
  for (const body of pool.moved) pool.movers.push(pool.fill(body, pool.candidateWorld));
  const direction = new Vector3(), offset = new Vector3();
  return axes.map(axis => {
    if (typeof axis.isRotary !== 'boolean' || typeof axis.getAxis !== 'function') {
      throw new Error(`Axis "${axis.node.name || axis.node.uuid}" lacks isRotary or getAxis`);
    }
    if (!axis.isRotary) return 0;
    const world = pool.candidateWorld.world(axis.node), e = world.elements;
    direction.copy(axis.getAxis()).transformDirection(world);
    let radius = 0;
    for (const mover of pool.movers) for (const shell of mover.parts) {
      if (!inside(shell.part.mesh, axis.node) || shell.box.isEmpty()) continue;
      const { min, max } = shell.box;
      for (let corner = 0; corner < 8; corner++) {
        offset.set((corner & 1 ? max.x : min.x) - e[12], (corner & 2 ? max.y : min.y) - e[13],
          (corner & 4 ? max.z : min.z) - e[14]);
        radius = Math.max(radius, offset.cross(direction).length());
      }
    }
    return radius;
  });
}

/** Check a single private joint pose against the cell. Null values keep the current locals. */
export function checkPose(
  manager: RVCollisionManager, robotNode: Object3D, axes: readonly PoseAxis[], values: readonly number[] | null,
  otherRobotNodes: readonly Object3D[] = NO_ROBOTS,
): PoseCheckResult {
  beginKernelQuery(manager.kernelViewer);
  try {
    requestCollisionKernel(manager.kernelViewer, 'collision.checkPose');
    if (manager.candidateProvider !== null) {
      return checkPoseCandidates(manager, robotNode, axes, values, otherRobotNodes);
    }
    return checkPoseLegacy(manager, robotNode, axes, values, otherRobotNodes);
  } finally { endKernelQuery(); }
}

/** The manager owns candidate policy; a probe only reads its evaluated pairs.
 * Both operands use the same hypothetical WorldReader, including self-collisions.
 * No detector state, scene matrix, drive or start-contact allowance is updated. */
function checkPoseCandidates(
  manager: RVCollisionManager, robotNode: Object3D, axes: readonly PoseAxis[], values: readonly number[] | null,
  otherRobotNodes: readonly Object3D[],
): PoseCheckResult {
  const start = performance.now();
  if (manager.isDirty) return { status: 'notReady', hint: 'Collision bodies are built at the next simulation tick. Start the simulation with sim.playPause {paused:false}, let it run briefly, then check again.' };
  let pool = pools.get(manager);
  if (pool && pool.generation !== manager.generation) { resetPoseProbePool(manager); pool = undefined; }
  if (!pool) { pool = new ProbePool(manager.generation, manager); pools.set(manager, pool); }
  pool.beginMovingGapMemo();
  pool.moved.clear();
  pool.candidateWorld.begin(axes, values);
  resetNarrowCounters(pool.narrowCounters);
  let enclosing: CollisionBody | undefined;
  for (const body of manager.bodies) {
    if (inside(robotNode, body.root) && (!enclosing || inside(body.root, enclosing.root))) enclosing = body;
    if (inside(body.root, robotNode)) pool.moved.add(body);
  }
  if (enclosing) pool.moved.add(enclosing);
  if (pool.moved.size === 0) return { status: 'noRole', hint: POSE_NO_ROLE_HINT };

  pool.candidateProbes.clear();
  pool.skippedBodies.clear();
  const result: Extract<PoseCheckResult, { status: 'ok' }> = {
    status: 'ok', collided: false, minGapMm: null, minGapKind: 'no-obstacles',
    minGapMovingMm: null, minGapMovingKind: 'no-obstacles', skippedOtherRobots: 0, ms: 0,
  };
  let minimum = Infinity, movingMinimum = Infinity, movingRefined = false;
  for (const pair of manager.pairs) {
    const a = manager.bodies[pair.i], b = manager.bodies[pair.j];
    if (!pool.moved.has(a) && !pool.moved.has(b)) continue;
    let skip = false;
    if (insideAny(a.root, otherRobotNodes)) { pool.skippedBodies.add(a); skip = true; }
    if (insideAny(b.root, otherRobotNodes)) { pool.skippedBodies.add(b); skip = true; }
    if (skip) continue;
    const pa = pool.candidateProbe(a, axes), pb = pool.candidateProbe(b, axes);
    if (pa.box.isEmpty() || pb.box.isEmpty()) continue;
    for (const sa of pa.parts) for (const sb of pb.parts) {
      const distance = gap(sa.box, sb.box);
      if (distance < minimum) {
        minimum = distance; result.nearest = { a: a.label || a.key, b: b.label || b.key };
      }
      if (movingGapEnabled && (sa.moving || sb.moving) && distance <= movingMinimum) {
        const mover = sa.moving ? sa : sb, counter = sa.moving ? sb : sa;
        const refined = counter.part.triangles > 0 && counter.part.triangles <= MOVING_GAP_MAX_TRIANGLES;
        const movingDistance = refined ? movingRefinedGap(pool, mover, counter, distance, movingMinimum, distance) : distance;
        if (movingDistance < movingMinimum) {
          movingMinimum = movingDistance; movingRefined = refined;
          result.nearestMoving = { a: a.label || a.key, b: b.label || b.key };
        } else if (movingDistance === movingMinimum && refined) movingRefined = true;
      }
      if (distance !== 0 || result.collided) continue;
      pool.witnessScratch.valid = false;
      if (!overlapParts(pool.kernelScope, sa.view, sb.view, MARGIN_M, touchEpsFor(maxAbs(sa.box, sb.box)), pool.narrowCounters, pool.witnessScratch)) continue;
      result.collided = true;
      result.pair = { a: a.key, b: b.key, roles: [a.role, b.role] };
      if (manager.candidateProvider!.startContact.isCaptured?.(pair.pairKey)) result.startContact = true;
    }
  }
  result.minGapMm = minimum === Infinity ? null : minimum * 1000;
  result.minGapKind = minimum === Infinity ? 'no-obstacles' : 'box-lower-bound';
  result.minGapMovingMm = result.collided ? 0 : movingMinimum === Infinity ? null : movingMinimum * 1000;
  result.minGapMovingKind = movingMinimum === Infinity ? (result.collided ? 'box-lower-bound' : 'no-obstacles')
    : movingRefined ? 'triangle-box-lower-bound' : 'box-lower-bound';
  result.skippedOtherRobots = pool.skippedBodies.size;
  result.ms = performance.now() - start;
  return result;
}

function checkPoseLegacy(
  manager: RVCollisionManager, robotNode: Object3D, axes: readonly PoseAxis[], values: readonly number[] | null,
  otherRobotNodes: readonly Object3D[],
): PoseCheckResult {
  const start = performance.now();
  let pool = pools.get(manager);
  if (pool && pool.generation !== manager.generation) { resetPoseProbePool(manager); pool = undefined; }
  if (manager.isDirty) return { status: 'notReady', hint: 'Collision bodies are built at the next simulation tick. Start the simulation with sim.playPause {paused:false}, let it run briefly, then check again.' };
  if (!pool) { pool = new ProbePool(manager.generation, manager); pools.set(manager, pool); }
  pool.beginMovingGapMemo();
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
  // Refresh once per call, including current-pose probes with null values. Static
  // robot geometry still participates in the unchanged legacy gap/narrowphase loops.
  const timed = movingGapTiming;
  const tFlags0 = timed ? performance.now() : 0;
  for (const mover of pool.movers) for (const shell of mover.parts) {
    shell.moving = false;
    for (const axis of axes) if (inside(shell.part.mesh, axis.node)) { shell.moving = true; break; }
  }
  const tFlags1 = timed ? performance.now() : 0;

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

  // Independent pruning: the old minimum may already be zero at a static base.
  const tBlock0 = timed ? performance.now() : 0;
  let tSorted = tBlock0;
  let movingMinimum = Infinity;
  let movingRefined = false;
  let movingA: CollisionBody | undefined, movingB: CollisionBody | undefined;
  if (!movingGapEnabled) {
    // Test-only measurement mode: no moving-gap computation.
  } else if (movingGapPruning) {
    const pairs = pool.movingPairs;
    pairs.count = 0;
    for (let m = 0; m < pool.movers.length; m++) for (let c = 0; c < pool.counters.length; c++) {
      const mover = pool.movers[m], counter = pool.counters[c];
      if (mover.body.role === counter.body.role || manager.isIgnored(mover.body.role, counter.body.role)) continue;
      if (mover.box.isEmpty() || counter.box.isEmpty()) continue;
      const bodyGap = gap(mover.box, counter.box); // once per body pair, shared by its part pairs
      for (let a = 0; a < mover.parts.length; a++) {
        if (!mover.parts[a].moving) continue;
        for (let b = 0; b < counter.parts.length; b++) pairs.add(m, c, a, b, gap(mover.parts[a].box, counter.parts[b].box), bodyGap);
      }
    }
    pairs.sort();
    if (timed) tSorted = performance.now();
    let movingIndex = Infinity;
    for (let i = 0; i < pairs.count; i++) {
      const pair = pairs.entries[i], mover = pool.movers[pair.mover], counter = pool.counters[pair.counter];
      // Strict bounds preserve refined ties even after sorting changes the running G.
      if (pair.bodyGap > movingMinimum) continue;
      if (pair.baseline > movingMinimum) continue;
      const a = mover.parts[pair.a], b = counter.parts[pair.b];
      const refined = b.part.triangles > 0 && b.part.triangles <= MOVING_GAP_MAX_TRIANGLES;
      const distance = refined ? movingRefinedGap(pool, a, b, pair.baseline, movingMinimum, pair.baseline) : pair.baseline;
      if (distance < movingMinimum) {
        movingMinimum = distance; movingRefined = refined;
        movingA = mover.body; movingB = counter.body; movingIndex = pair.originalIndex;
      } else if (distance === movingMinimum) {
        if (refined) movingRefined = true;
        if (pair.originalIndex < movingIndex && distance !== Infinity) {
          movingA = mover.body; movingB = counter.body; movingIndex = pair.originalIndex;
        }
      }
    }
    pairs.count = 0;
  } else {
    for (const mover of pool.movers) for (const counter of pool.counters) {
      if (mover.body.role === counter.body.role || manager.isIgnored(mover.body.role, counter.body.role)) continue;
      if (mover.box.isEmpty() || counter.box.isEmpty() || gap(mover.box, counter.box) > movingMinimum) continue;
      for (const a of mover.parts) {
        if (!a.moving) continue;
        for (const b of counter.parts) {
          const baseline = gap(a.box, b.box);
          if (baseline > movingMinimum) continue;
          const refined = b.part.triangles > 0 && b.part.triangles <= MOVING_GAP_MAX_TRIANGLES;
          const distance = refined ? movingRefinedGap(pool, a, b, baseline) : baseline;
          if (distance < movingMinimum) { movingMinimum = distance; movingRefined = refined; movingA = mover.body; movingB = counter.body; }
          else if (distance === movingMinimum && refined) movingRefined = true;
        }
      }
    }
  }
  const tBlock1 = timed ? performance.now() : 0;
  // A tie uses triangle-box-lower-bound if ANY minimizing pair was refined;
  // otherwise use box-lower-bound, or null/no-obstacles if no moving pair exists.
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
    minGapMovingMm: movingMinimum === Infinity ? null : movingMinimum * 1000,
    minGapMovingKind: movingMinimum === Infinity ? 'no-obstacles' : movingRefined ? 'triangle-box-lower-bound' : 'box-lower-bound',
  };
  if (nearA && nearB) result.nearest = { a: nearA.label || nearA.key, b: nearB.label || nearB.key };
  if (movingA && movingB) result.nearestMoving = { a: movingA.label || movingA.key, b: movingB.label || movingB.key };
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
    if (!overlapParts(pool.kernelScope, a.view, b.view, MARGIN_M, touchEpsFor(maxAbs(a.box, b.box)), pool.narrowCounters, pool.witnessScratch)) continue;
    pool.lastA = a; pool.lastB = b;
    result.collided = true;
    result.pair = { a: a.body.key, b: b.body.key, roles: [a.body.role, b.body.role] };
    break;
  }
  if (result.collided) {
    result.minGapMovingMm = 0;
    // Collision takes precedence even if only a static part hit and no moving pair exists.
    if (result.minGapMovingKind === 'no-obstacles') result.minGapMovingKind = 'box-lower-bound';
  }
  result.ms = performance.now() - start;
  if (timed) {
    movingGapTimes.checkPoseCalls++; movingGapTimes.checkPoseMs += result.ms;
    movingGapTimes.movingFlagMs += tFlags1 - tFlags0;
    movingGapTimes.pairCollectMs += tSorted - tBlock0; movingGapTimes.refineMs += tBlock1 - tSorted;
    movingGapTimes.movingGapMs += (tFlags1 - tFlags0) + (tBlock1 - tBlock0);
  }
  return result;
}
