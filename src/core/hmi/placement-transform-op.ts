// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * placement-transform-op — the ONE place where a placement transform becomes a
 * document edit (plan-2592 Phase 1, K2/K3/K10/K11).
 *
 * Every writer of a placement root's TRS (gizmo drag end, rotate, flip, Inspector
 * Position/Rotation, Set-Position dialog, multi-select drag, `layout.move` / MCP)
 * hands the UNCHANGED before pose it captured at gesture start and the final after
 * pose to {@link buildPlacementTransformOp}. The builder returns ONE op: the plain
 * `transformPlacement` op when nothing follows the placement (byte for byte what the
 * writers recorded before), otherwise a composite that also carries the programs
 * bound to the placement as absolute `transformNode` edits. Undo, redo and document
 * replay apply those stored edits; nothing re-derives the carried set.
 *
 * Binding is DERIVED, never stored (node-identity 14, component-model 7): a program
 * is bound to a moved placement when the robot (IKPath, core) or mechanism
 * (MechanismPath, registered by the private mechanism-planner feature through
 * {@link registerPlacementProgramResolver}, tier-boundary 6/7) lies in it — at any
 * depth, so a nested placement is carried when an outer one moves.
 *
 * The carried set (K2): the bound program nodes plus every waypoint a bound program
 * addresses in its `Path`. A node whose ancestor already moves is not written (it
 * follows). A waypoint also addressed by a program that is NOT bound to the same
 * placement stays where it is (`skipped: shared-waypoint`); if it sits below a
 * carried node it gets a compensating local edit so it stays fixed in world space
 * (K10); the same holds for programs bound to nothing and the waypoints only they
 * address. Only nodes owned by the project document are written — never a TRS
 * override into placed content (node-identity 9); a bound program that would need
 * one refuses the move, as does a scaled placement, a non-rigid motion, or a node
 * whose new pose its local TRS cannot express (non-uniformly scaled parent).
 *
 * Only a RIGID CO-MOVE — a node moved by the same delta as every robot/mechanism
 * whose program addresses it — is marked (`markPlacementCarried`): the IKTarget
 * transform participant keeps its joint values (K11). A compensation is not marked;
 * the participant applies its usual rules to it (single robot: re-solve; several
 * robots: "not taught" plus a Problems entry).
 *
 * The caller runs the builder INSIDE the document queue (`applyPlanned`, the
 * planner's serial placement-transform channel): the before pose of the placement
 * and the point poses are read from the same committed state.
 *
 * An IK point whose relation to one of its robots changes without a co-move (a
 * robot moves, the point stays, or the other way round) always gets an edit the
 * IKTarget participant answers in the same op — re-solve or "not taught".
 */

import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import type { Object3D } from 'three';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { RVIKPath } from '../engine/rv-ik-path';
import { ROOT_OCCURRENCE } from '../engine/rv-node-id';
import { isPlacementCarried, markPlacementCarried } from '../engine/rv-placement-carried';
import { freshOpId } from '../ops/rv-op-utils';
import { makeComposite } from '../ops/rv-unified-ops';
import type { RvCompositeOp, RvScenePrimitiveOp, RvTransformNodeOp, RvTransformPlacementOp } from '../ops/rv-unified-ops';

type Vec3 = [number, number, number];

/** A placement record pose: position (m) and Euler XYZ rotation (deg) in the record frame, plus scale. */
export interface PlacementPose {
  readonly position: Vec3;
  readonly rotation: Vec3;
  readonly scale: Vec3;
}

/** One placement of the step. */
export interface PlacementTransformRoot {
  readonly placementId: string;
  /** The placement root node. */
  readonly node: Object3D;
  /** The node the record pose is relative to (layout / model root), NOT a multi-select pivot. */
  readonly frame: Object3D | null;
  /** The unchanged pose captured at gesture start. */
  readonly before: PlacementPose;
  /** The final pose. */
  readonly after: PlacementPose;
}

/** A program as the placement transform sees it: what anchors it and which waypoints it addresses. */
export interface PlacementProgramBinding {
  /** The program node (IKPath / MechanismPath). */
  readonly program: Object3D;
  /** The robot / mechanism node; the program follows every placement that contains it. */
  readonly anchor: Object3D | null;
  /** The waypoint nodes its `Path` addresses (resolved, unresolved ones left out). */
  readonly waypoints: readonly Object3D[];
}

/** Lists the programs of one component type. Pure read, called once per built step. */
export type PlacementProgramResolver = (registry: NodeRegistry) => Iterable<PlacementProgramBinding>;

export interface PlacementTransformBuild {
  /** The plain `transformPlacement` op (nothing carried, single root) or one composite. */
  readonly op: RvScenePrimitiveOp | RvCompositeOp;
  /** Paths of the nodes moved with the placement. */
  readonly carried: readonly string[];
  /** Paths of excluded nodes below a carried node, kept fixed in world space (K10). */
  readonly compensated: readonly string[];
  readonly skipped: ReadonlyArray<{ readonly nodePath: string; readonly reason: 'shared-waypoint' }>;
  /** IK points whose relation to a robot changed; the participant re-solves them or marks them "not taught". */
  readonly invalidated?: readonly string[];
  /** Non-null: the step must not be recorded and the live preview returns to `before`. */
  readonly refusal: string | null;
}

const resolvers = new Map<string, PlacementProgramResolver>();

/**
 * Register the program binding of one component type (core: IKPath; the private
 * mechanism-planner feature: MechanismPath). Returns the removal.
 */
export function registerPlacementProgramResolver(type: string, resolver: PlacementProgramResolver): () => void {
  resolvers.set(type, resolver);
  return () => { if (resolvers.get(type) === resolver) resolvers.delete(type); };
}

/**
 * Does any program bind to one of `roots` (its robot/mechanism lies in it)? A pure
 * binding question — no pose is read — so a writer may ask it before queueing.
 */
export function placementCarriesPrograms(roots: readonly Object3D[], registry: NodeRegistry | null | undefined): boolean {
  if (!registry || roots.length === 0) return false;
  const set = new Set(roots);
  for (const resolver of resolvers.values()) {
    for (const b of resolver(registry)) {
      for (let n: Object3D | null = b.anchor; n; n = n.parent) if (set.has(n)) return true;
    }
  }
  return false;
}

/** Core binding: an IKPath follows the placement of its (effective) robot. */
function* ikPathBindings(registry: NodeRegistry): Iterable<PlacementProgramBinding> {
  for (const { instance } of registry.getAll<RVIKPath>('IKPath')) {
    if (!instance?.node) continue;
    yield {
      program: instance.node,
      anchor: instance.robot?.node ?? null,
      waypoints: (instance.targets ?? []).map(t => t.node).filter((n): n is Object3D => !!n),
    };
  }
}
registerPlacementProgramResolver('IKPath', ikPathBindings);

const EPS = 1e-9;
const RIGID_EPS = 1e-6;
const _p = new Vector3();
const _q = new Quaternion();
const _s = new Vector3();
const _e = new Euler();

function poseMatrix(pose: PlacementPose, out = new Matrix4()): Matrix4 {
  _e.set(pose.rotation[0] * Math.PI / 180, pose.rotation[1] * Math.PI / 180, pose.rotation[2] * Math.PI / 180);
  return out.compose(_p.fromArray(pose.position), _q.setFromEuler(_e), _s.fromArray(pose.scale));
}

function freshWorld(node: Object3D): Matrix4 {
  node.updateWorldMatrix(true, false);
  return node.matrixWorld;
}

function samePose(a: PlacementPose, b: PlacementPose): boolean {
  const eq = (x: readonly number[], y: readonly number[]) => x.every((v, i) => Math.abs(v - y[i]) <= EPS);
  return eq(a.position, b.position) && eq(a.rotation, b.rotation) && eq(a.scale, b.scale);
}

function sameMatrix(a: Matrix4, b: Matrix4): boolean {
  for (let i = 0; i < 16; i++) if (Math.abs(a.elements[i] - b.elements[i]) > RIGID_EPS) return false;
  return true;
}

function isRigid(m: Matrix4): boolean {
  const e = m.elements;
  for (const v of e) if (!Number.isFinite(v)) return false;
  const cols = [[e[0], e[1], e[2]], [e[4], e[5], e[6]], [e[8], e[9], e[10]]];
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(dot(cols[i], cols[i]) - 1) > RIGID_EPS) return false;
    for (let j = i + 1; j < 3; j++) if (Math.abs(dot(cols[i], cols[j])) > RIGID_EPS) return false;
  }
  return m.determinant() > 0;
}

function unitScale(pose: PlacementPose): boolean {
  return pose.scale.every(v => Math.abs(v - 1) <= RIGID_EPS);
}

/** The local TRS the executors see (a matrix-frozen node: its world relative to its parent). */
function localPose(node: Object3D): { position: Vec3; quaternion: [number, number, number, number] } {
  if ((node.userData as Record<string, unknown>)?.__rvMovable || node.matrixAutoUpdate) {
    return { position: node.position.toArray() as Vec3, quaternion: node.quaternion.toArray() as [number, number, number, number] };
  }
  const local = freshWorld(node).clone();
  if (node.parent) local.premultiply(freshWorld(node.parent).clone().invert());
  local.decompose(_p, _q, _s);
  return { position: _p.toArray() as Vec3, quaternion: _q.toArray() as [number, number, number, number] };
}

/** The local scale the executors keep (an op without scale never changes it). */
function localScale(node: Object3D): Vector3 {
  if ((node.userData as Record<string, unknown>)?.__rvMovable || node.matrixAutoUpdate) return node.scale.clone();
  const local = freshWorld(node).clone();
  if (node.parent) local.premultiply(freshWorld(node.parent).clone().invert());
  const p = new Vector3(), q = new Quaternion(), s = new Vector3();
  local.decompose(p, q, s);
  return s;
}

/** Equal within a tolerance relative to the matrix magnitude. */
function sameMatrixRel(a: Matrix4, b: Matrix4): boolean {
  let scale = 1;
  for (const v of b.elements) scale = Math.max(scale, Math.abs(v));
  for (let i = 0; i < 16; i++) if (Math.abs(a.elements[i] - b.elements[i]) > RIGID_EPS * scale) return false;
  return true;
}

/** The placement-record plain op — exactly what the writers recorded before plan-2592. */
export function transformPlacementOp(root: Pick<PlacementTransformRoot, 'placementId' | 'before' | 'after'>): RvTransformPlacementOp {
  return {
    id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'transformPlacement', placementId: root.placementId,
    position: [...root.after.position], rotation: [...root.after.rotation], scale: [...root.after.scale],
    prev: { position: [...root.before.position], rotation: [...root.before.rotation], scale: [...root.before.scale] },
  } as RvTransformPlacementOp;
}

/**
 * The world motion of everything rigidly inside the moved roots `chain` (outermost
 * first; nested placements moved in the same step compose).
 */
function chainDelta(chain: readonly PlacementTransformRoot[]): Matrix4 {
  const before = new Matrix4(), after = new Matrix4(), m = new Matrix4();
  for (let i = 0; i < chain.length; i++) {
    const r = chain[i];
    if (i === 0) {
      const frame = r.frame ? freshWorld(r.frame) : new Matrix4();
      before.copy(frame); after.copy(frame);
    } else {
      // The live relation between the outer root and this root's frame is rigid in either pose.
      const prev = chain[i - 1].node;
      const rel = freshWorld(prev).clone().invert().multiply(r.frame ? freshWorld(r.frame) : new Matrix4());
      before.multiply(rel); after.multiply(rel);
    }
    before.multiply(poseMatrix(r.before, m));
    after.multiply(poseMatrix(r.after, m));
  }
  return after.multiply(before.invert());
}

function ancestorsOrSelf(node: Object3D): Object3D[] {
  const out: Object3D[] = [];
  for (let n: Object3D | null = node; n; n = n.parent) out.push(n);
  return out;
}

/**
 * Build the edit of one placement transform step (K3). Pure planning: reads the
 * scene and the registry, writes nothing; the caller applies `op` as one history
 * step or, on `refusal`, resets the live preview to `before`.
 */
export function buildPlacementTransformOp(
  roots: readonly PlacementTransformRoot[],
  registry: NodeRegistry | null | undefined,
  label = 'Move placement',
): PlacementTransformBuild {
  const plain: RvTransformPlacementOp[] = roots.map(transformPlacementOp);
  const plainOp = (): RvScenePrimitiveOp | RvCompositeOp =>
    plain.length === 1 ? plain[0] : makeComposite('scene', label, plain) as RvCompositeOp;
  const nothing = (refusal: string | null = null): PlacementTransformBuild =>
    ({ op: plainOp(), carried: [], compensated: [], skipped: [], refusal });

  const moving = roots.filter(r => !samePose(r.before, r.after));
  if (!registry || moving.length === 0 || resolvers.size === 0) return nothing();
  const movedByNode = new Map<Object3D, PlacementTransformRoot>();
  for (const r of moving) movedByNode.set(r.node, r);
  const movedChain = (node: Object3D): PlacementTransformRoot[] =>
    ancestorsOrSelf(node).filter(n => movedByNode.has(n)).reverse().map(n => movedByNode.get(n)!);

  // 1. Bound programs: the anchor lies in a moved placement. Unbound ones are kept
  //    too: under a carried program they must stay where they are (K10).
  interface Bound { binding: PlacementProgramBinding; root: Object3D; delta: Matrix4 }
  const bound: Bound[] = [];
  const unbound: PlacementProgramBinding[] = [];
  const unboundWaypoints = new Set<Object3D>();
  for (const resolver of resolvers.values()) {
    for (const binding of resolver(registry)) {
      const chain = binding.anchor ? movedChain(binding.anchor) : [];
      if (chain.length === 0) {
        unbound.push(binding);
        for (const w of binding.waypoints) unboundWaypoints.add(w);
        continue;
      }
      bound.push({ binding, root: chain[chain.length - 1].node, delta: chainDelta(chain) });
    }
  }

  // 2. The wanted world motion per node (K2). Inside a moved placement = already moving.
  //    kind 'carry': moves with its robot/mechanism (a rigid co-move, K11);
  //    'shared': a waypoint of a bound program that another program (unbound, or bound
  //    to another placement or motion) also addresses — stays, reported;
  //    'excluded': an unbound program or a waypoint only unbound programs address — stays.
  type Want = { delta: Matrix4; root: Object3D | null; kind: 'carry' | 'shared' | 'excluded' };
  const insideMoved = (n: Object3D) => movedChain(n).length > 0;
  const want = new Map<Object3D, Want>();
  const waypointBindings = new Map<Object3D, Bound[]>();
  for (const b of bound) for (const w of b.binding.waypoints) {
    let list = waypointBindings.get(w);
    if (!list) waypointBindings.set(w, list = []);
    list.push(b);
  }
  for (const b of bound) {
    if (!insideMoved(b.binding.program)) want.set(b.binding.program, { delta: b.delta, root: b.root, kind: 'carry' });
    for (const w of b.binding.waypoints) {
      if (insideMoved(w) || want.has(w)) continue;
      const users = waypointBindings.get(w) ?? [];
      const shared = unboundWaypoints.has(w)
        || users.some(u => u.root !== b.root || !sameMatrix(u.delta, b.delta));
      want.set(w, shared ? { delta: new Matrix4(), root: null, kind: 'shared' } : { delta: b.delta, root: b.root, kind: 'carry' });
    }
  }
  for (const u of unbound) {
    for (const n of [u.program, ...u.waypoints]) {
      if (insideMoved(n) || want.has(n)) continue;
      want.set(n, { delta: new Matrix4(), root: null, kind: 'excluded' });
    }
  }

  // 3. Top-down: write only where the inherited motion differs from the wanted one.
  const ordered = [...want.keys()].sort((a, b) => ancestorsOrSelf(a).length - ancestorsOrSelf(b).length);
  const written = new Map<Object3D, Matrix4>();
  const inherited = (n: Object3D): Matrix4 => {
    for (let a = n.parent; a; a = a.parent) { const d = written.get(a); if (d) return d; }
    return new Matrix4();
  };
  const edits: RvScenePrimitiveOp[] = [];
  const edited = new Map<Object3D, RvTransformNodeOp>();
  const carried: string[] = [], compensated: string[] = [], invalidated: string[] = [];
  const skipped: Array<{ nodePath: string; reason: 'shared-waypoint' }> = [];
  for (const node of ordered) {
    const w = want.get(node)!;
    const path = registry.getPathForNode(node) ?? node.name;
    const from = inherited(node);
    if (w.kind === 'shared') skipped.push({ nodePath: path, reason: 'shared-waypoint' });
    if (sameMatrix(from, w.delta)) continue; // follows its carried ancestor, or stays where it is
    if (w.kind === 'carry') {
      const root = moving.find(r => r.node === w.root)!;
      if (!unitScale(root.before) || !unitScale(root.after)) {
        return nothing(`"${root.node.name || root.placementId}" is scaled - programs follow only a placement with scale 1`);
      }
      if (!isRigid(w.delta)) return nothing(`"${root.node.name || root.placementId}" does not move rigidly - its programs cannot follow`);
    }
    if (registry.docOccurrenceOf(node) !== ROOT_OCCURRENCE) {
      return nothing(`"${node.name || path}" belongs to placed content and cannot follow the placement`);
    }
    const world = freshWorld(node);
    const parentWorld = node.parent ? freshWorld(node.parent) : new Matrix4();
    const local = from.clone().multiply(parentWorld).invert().multiply(w.delta).multiply(world);
    local.decompose(_p, _q, _s);
    const transform = { position: _p.toArray() as Vec3, quaternion: _q.toArray() as [number, number, number, number] };
    if (![...transform.position, ...transform.quaternion].every(Number.isFinite)) {
      return nothing(`"${node.name || path}" cannot be expressed in its parent frame`);
    }
    // The edit keeps the node's local scale (no scale in the op). Under a non-uniformly
    // scaled parent a rotation needs a sheared local matrix: not representable, refuse.
    const kept = new Matrix4().compose(_p.fromArray(transform.position), _q.fromArray(transform.quaternion), localScale(node));
    if (!sameMatrixRel(kept, local)) {
      return nothing(`"${node.name || path}" sits under a non-uniformly scaled parent - it cannot follow this move without changing its shape`);
    }
    const edit: RvTransformNodeOp = {
      id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'transformNode', nodePath: path,
      transform, prev: localPose(node),
    };
    // K11: only a co-move with every robot/mechanism using the node keeps stored joint
    // values; a compensation (world-fixed, K10) goes through the participant's own rules.
    if (w.kind === 'carry') markPlacementCarried(edit);
    edits.push(edit);
    edited.set(node, edit);
    written.set(node, w.delta);
    (w.kind === 'carry' ? carried : compensated).push(path);
  }

  // 4. (gate round 2, d) Every IK point whose relation to one of its robots changes — a
  //    robot moves and the point does not, or the other way round — gets an edit the
  //    IKTarget participant answers in the SAME op (re-solve, or "not taught"): a
  //    world-fixed point without a TRS edit gets an unmarked no-op transform; a point
  //    inside moved placed content cannot take a transform (node-identity 9) and is set
  //    "not taught" as a component value. A rigid co-move needs nothing.
  const users = new Map<Object3D, Matrix4[]>();
  const use = (w: Object3D, d: Matrix4): void => { const l = users.get(w); if (l) l.push(d); else users.set(w, [d]); };
  for (const b of bound) for (const w of b.binding.waypoints) use(w, b.delta);
  // A program without a resolved robot has no relation to keep.
  for (const u of unbound) if (u.anchor) for (const w of u.waypoints) use(w, new Matrix4());
  for (const [node, deltas] of users) {
    const raw = (node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['IKTarget'];
    if (!raw) continue;
    const inside = insideMoved(node);
    const pointDelta = inside ? chainDelta(movedChain(node)) : written.get(node) ?? inherited(node);
    if (deltas.every(d => sameMatrix(d, pointDelta))) continue;
    const own = edited.get(node);
    if (own && !isPlacementCarried(own)) continue; // the participant answers this edit already
    const path = registry.getPathForNode(node) ?? node.name;
    if (inside) {
      edits.push({ id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'setField', nodePath: path,
        componentType: 'IKTarget', fieldName: 'AxisPos', value: [], prev: JSON.parse(JSON.stringify(raw['AxisPos'] ?? null)) });
    } else {
      if (registry.docOccurrenceOf(node) !== ROOT_OCCURRENCE) {
        return nothing(`"${node.name || path}" belongs to placed content and cannot follow the placement`);
      }
      const pose = localPose(node);
      edits.push({ id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'transformNode', nodePath: path,
        transform: localPose(node), prev: pose });
    }
    invalidated.push(path);
  }
  if (edits.length === 0) return { op: plainOp(), carried, compensated, skipped, refusal: null, invalidated };
  return {
    op: makeComposite('scene', label, [...plain, ...edits]) as RvCompositeOp,
    carried, compensated, skipped, refusal: null, invalidated,
  };
}
