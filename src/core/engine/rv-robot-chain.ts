// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Runtime home-chain geometry; rig authoring stays behind its existing callers. */
import type { Object3D } from 'three';
import { Matrix4, Quaternion, Vector3 } from 'three';
import type { RVDrive } from './rv-drive';
import { refreshWorldMatrix } from './rv-world-matrix';
import { toolTransformOf } from './rv-robot-tool-change-port';
import { assertRigidPlacementFrame } from './rv-rigid-frame';
import { isSerialChain, type SerialChainParams, type JointChainParams } from './rv-ik-solver';
import { DriveDirection, directionToGltfAxis, isRotation } from './rv-coordinate-utils';
import {
  chainFk, quatRotate, angleBetweenDeg, type Vec3, vecDot, vecLength, vecNormalize,
  vecRejectFrom, vecSub,
} from './rv-robot-fk';

/** Float-export tolerance; larger deviations are not SCARA geometry. */
const SCARA_PARALLEL_TOLERANCE_DEG = 1e-3;

/** Axis origins and directions of the chain at its HOME pose, robot-local. */
export interface ChainGeometry {
  /** Axis origin per joint, robot-local meters. */
  origins: Vec3[];
  /** Unit rotation direction per joint, robot-local. */
  directions: Vec3[];
  /** The flange (axis-6) origin — `origins[5]`, named for readability. */
  flange: Vec3;
  /** TCP position relative to axis 6, in glTF axis-6-local metres; internal geometry. */
  // Plan-2408 converts this measured displacement to Unity TCP-local metres only
  // when writing RobotIK.ToolOffset; the estimate itself retains its chain frame.
  toolOffset: Vec3;
  /** The wrist point: where the axis-4 and axis-5 lines come closest. */
  wrist: Vec3;
  /** How far apart those two lines are there — 0 for a textbook wrist. */
  wristLineGapM: number;
  /** Distance from the wrist point to the axis-6 LINE: 0 = spherical wrist. */
  wristToAxis6M: number;
}

/**
 * Axis origins and directions at the home pose, from the chain the robot
 * already derives. Reusing {@link JointChainParams} rather than walking the
 * scene again is deliberate: the chain IS the rig's own view of its geometry,
 * so a derivation built on it cannot disagree with the solver about where an
 * axis is.
 */
export function chainGeometry(chain: JointChainParams): ChainGeometry {
  const { quatMul, quatRotate } = geomHelpers();
  const origins: Vec3[] = [];
  const directions: Vec3[] = [];

  let pos: Vec3 = [chain.axisHomePos[0], chain.axisHomePos[1], chain.axisHomePos[2]];
  let rot: [number, number, number, number] = [
    chain.axisHomeRot[0], chain.axisHomeRot[1], chain.axisHomeRot[2], chain.axisHomeRot[3],
  ];
  origins.push(pos);
  directions.push(vecNormalize(quatRotate(rot, [chain.axisDir[0], chain.axisDir[1], chain.axisDir[2]])));
  for (let i = 1; i < 6; i++) {
    const off = quatRotate(rot, [chain.axisHomePos[i * 3], chain.axisHomePos[i * 3 + 1], chain.axisHomePos[i * 3 + 2]]);
    pos = [pos[0] + off[0], pos[1] + off[1], pos[2] + off[2]];
    rot = quatMul(rot, [
      chain.axisHomeRot[i * 4], chain.axisHomeRot[i * 4 + 1],
      chain.axisHomeRot[i * 4 + 2], chain.axisHomeRot[i * 4 + 3],
    ]);
    origins.push(pos);
    directions.push(vecNormalize(quatRotate(rot, [
      chain.axisDir[i * 3], chain.axisDir[i * 3 + 1], chain.axisDir[i * 3 + 2],
    ])));
  }

  const flange = origins[5];
  const { point: wrist, gap: wristLineGapM } = closestPointBetweenLines(
    origins[3], directions[3], origins[4], directions[4],
  );
  const wristToAxis6M = distancePointToLine(wrist, origins[5], directions[5]);

  return {
    origins,
    directions,
    flange,
    // `tcpLocalOffset` is already expressed in the glTF axis-6 frame, so this
    // geometric estimate needs no re-derivation or coordinate conversion.
    // Plan-2408 keeps that internal frame distinct from serialized ToolOffset:
    // buildRobotIkRigFields rotates into TCP-local Unity metres at authoring.
    toolOffset: [...chain.tcpLocalOffset] as Vec3,
    wrist,
    wristLineGapM,
    wristToAxis6M,
  };
}

/** Local copies so this module needs no three.js and no import cycle. */
function geomHelpers() {
  return {
    quatMul(a: [number, number, number, number], b: [number, number, number, number]): [number, number, number, number] {
      return [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
      ];
    },
    quatRotate(q: [number, number, number, number], v: Vec3): Vec3 {
      const [x, y, z, w] = q;
      const tx = 2 * (y * v[2] - z * v[1]);
      const ty = 2 * (z * v[0] - x * v[2]);
      const tz = 2 * (x * v[1] - y * v[0]);
      return [
        v[0] + w * tx + (y * tz - z * ty),
        v[1] + w * ty + (z * tx - x * tz),
        v[2] + w * tz + (x * ty - y * tx),
      ];
    },
  };
}

/** Perpendicular distance from a point to the line `(origin, dir)`. */
export function distancePointToLine(point: Vec3, origin: Vec3, dir: Vec3): number {
  return vecLength(vecRejectFrom(vecSub(point, origin), vecNormalize(dir)));
}

/**
 * The midpoint of the shortest segment between two lines, plus that segment's
 * length. For intersecting lines it IS the intersection and the gap is 0; for
 * parallel lines it falls back to the projection of `o2` onto line 1, which is
 * the only defensible answer and comes with a non-zero gap so a caller can see
 * the degeneracy.
 */
export function closestPointBetweenLines(
  o1: Vec3, d1: Vec3, o2: Vec3, d2: Vec3,
): { point: Vec3; gap: number } {
  const u = vecNormalize(d1);
  const v = vecNormalize(d2);
  const w = vecSub(o2, o1);
  const uv = vecDot(u, v);
  const den = 1 - uv * uv;
  if (Math.abs(den) < 1e-9) {
    // Parallel: every point of line 1 is equidistant. Project `o2` onto it.
    const t = vecDot(w, u);
    const p: Vec3 = [o1[0] + t * u[0], o1[1] + t * u[1], o1[2] + t * u[2]];
    return { point: p, gap: vecLength(vecSub(o2, p)) };
  }
  const s = (vecDot(w, u) - uv * vecDot(w, v)) / den;
  const t = (uv * vecDot(w, u) - vecDot(w, v)) / den;
  const p1: Vec3 = [o1[0] + s * u[0], o1[1] + s * u[1], o1[2] + s * u[2]];
  const p2: Vec3 = [o2[0] + t * v[0], o2[1] + t * v[1], o2[2] + t * v[2]];
  return {
    point: [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2, (p1[2] + p2[2]) / 2],
    gap: vecLength(vecSub(p1, p2)),
  };
}

export interface RobotChainFrameRefusal {
  code: 'robot-chain-frame-not-rigid';
  node: Object3D;
  reason: string;
}

/** Shared readable diagnosis for runtime RobotIK and SCARA rig derivation. */
export { robotChainFrameFailure } from './rv-robot-chain-diagnostic';

/**
 * Compose the drive-value-zero pose for ALL drives without moving nodes.
 * RVDrive owns value -> local pose, including Offset and direction conventions.
 * Folding Offset into each home transform leaves every solver input/output in
 * command values; FK, OPW mapping and the Cobot ABI need no second conversion.
 * An optional refusal object is cleared on entry and populated only when an
 * axis/TCP relative frame is sheared or degenerate. Orthogonal scale, including
 * mirrored frames, retains the original decomposition and every output bit;
 * placements still use the shared check's stricter refusal policy unchanged.
 * The diagnostic node is transient runtime data, never a stored reference or
 * a new node address.
 */
export function chainFromAxisDrives(
  root: Object3D,
  axes: readonly RVDrive[],
  tcp: Object3D | null,
  homeDrives: readonly RVDrive[] = axes,
  refusal?: Partial<RobotChainFrameRefusal>,
): JointChainParams | null {
  if (refusal) {
    delete refusal.code; delete refusal.node; delete refusal.reason;
  }
  const count = axes.length;
  const serial = isSerialAxisCount(count);
  if (!serial && !(count === 6 && axes.every(d => isRotation(d.Direction)))) return null;
  if (serial && axes.some(d => d.Direction === DriveDirection.Virtual)) return null;
  const byNode = new Map([...homeDrives, ...axes].map(d => [d.node, d]));
  const worlds = new Map<Object3D, Matrix4>();
  const locals = new Map<Object3D, Matrix4>();
  const parents = new Map<Object3D, Object3D | null>();
  const toolWorlds = new Set<Object3D>();
  const visiting = new Set<Object3D>();
  const hp = new Vector3(), hq = new Quaternion();
  const worldAtHome = (node: Object3D): Matrix4 => {
    const cached = worlds.get(node);
    if (cached) return cached;
    if (visiting.has(node)) throw new Error('Physical hierarchy contains a cycle.');
    visiting.add(node);
    const tool = toolTransformOf(node);
    const parent = tool ? tool.parent : node.parent;
    const parentWorld = parent ? worldAtHome(parent) : new Matrix4();
    const inTool = !!tool || !!parent && toolWorlds.has(parent);
    if (inTool) toolWorlds.add(node);
    const drive = byNode.get(node);
    let local: Matrix4;
    if (tool) {
      local = tool.local;
    } else if (drive) {
      drive.computePoseTransform(0, hp, hq);
      local = new Matrix4().compose(hp, hq, node.scale);
    } else if (node.matrixAutoUpdate) {
      local = new Matrix4().compose(node.position, node.quaternion, node.scale);
    } else if (inTool) {
      // A frozen descendant's local matrix is constant; its physical world
      // matrix may still be from before the coupling/last axis write.
      local = node.matrix;
    } else {
      // Frozen bake nodes carry authoritative world matrices, not live locals.
      local = node.parent
        ? new Matrix4().copy(node.parent.matrixWorld).invert().multiply(node.matrixWorld)
        : node.matrixWorld.clone();
    }
    const world = parentWorld.clone().multiply(local);
    locals.set(node, local);
    parents.set(node, parent);
    worlds.set(node, world);
    visiting.delete(node);
    return world;
  };
  const refusesFrame = (matrix: Matrix4, target: Object3D, previous: Object3D): boolean => {
    const check = assertRigidPlacementFrame(matrix);
    if (check.ok || (check.reason !== 'sheared' && check.reason !== 'degenerate')) return false;
    if (refusal) {
      // Follow precisely the effective local/tool transforms used by worldAtHome.
      // The nearest non-rigid source may be scale that introduces shear only
      // when composed with the target rotation. Exclude the previous axis/root.
      // Stop at any ancestor of previous, so sibling branches cannot blame a
      // shared ancestor outside their relative segment. Uniform scale is never
      // the source of shear or a collapsed basis: match the actual refusal reason.
      // A degenerate local followed by rotation can yield nonzero but collinear
      // columns, classified as sheared by the shared check. Name that collapsed
      // source too, without changing placement tolerances or classification.
      const previousAncestors = new Set<Object3D>();
      for (let node: Object3D | null = previous; node; node = parents.get(node) ?? null) {
        previousAncestors.add(node);
      }
      let source = target;
      for (let node: Object3D | null = target; node && !previousAncestors.has(node); node = parents.get(node) ?? null) {
        const local = locals.get(node);
        if (!local) continue;
        const localCheck = assertRigidPlacementFrame(local);
        if (!localCheck.ok && (localCheck.reason === 'degenerate'
          || check.reason === 'sheared' && (localCheck.reason === 'sheared' || localCheck.reason === 'non-uniform'))) {
          source = node; break;
        }
      }
      Object.assign(refusal, { code: 'robot-chain-frame-not-rigid', node: source, reason: check.reason });
    }
    return true;
  };
  const axisHomePos = new Float64Array(count * 3);
  const axisHomeRot = new Float64Array(count * 4);
  const axisDir = new Float64Array(count * 3);

  const rel = new Matrix4();
  const pos = new Vector3();
  const quat = new Quaternion();
  const scl = new Vector3();
  let anyLimits = false;

  for (let i = 0; i < count; i++) {
    const drive = axes[i];
    const axisNode = drive.node;
    const prevNode = i === 0 ? root : axes[i - 1].node;
    rel.copy(worldAtHome(prevNode)).invert().multiply(worldAtHome(axisNode));
    if (refusesFrame(rel, axisNode, prevNode)) return null;
    rel.decompose(pos, quat, scl);
    axisHomePos[i * 3] = pos.x; axisHomePos[i * 3 + 1] = pos.y; axisHomePos[i * 3 + 2] = pos.z;
    axisHomeRot[i * 4] = quat.x; axisHomeRot[i * 4 + 1] = quat.y;
    axisHomeRot[i * 4 + 2] = quat.z; axisHomeRot[i * 4 + 3] = quat.w;
    const dir = directionToGltfAxis(drive.Direction);
    if (drive.ReverseDirection) dir.negate();
    axisDir[i * 3] = dir.x; axisDir[i * 3 + 1] = dir.y; axisDir[i * 3 + 2] = dir.z;
    if (drive.UseLimits) anyLimits = true;
  }

  let tcpLocalOffset: [number, number, number] = [0, 0, 0];
  let tcpLocalRot: [number, number, number, number] = [0, 0, 0, 1];
  if (tcp) {
    rel.copy(worldAtHome(axes[count - 1].node)).invert().multiply(worldAtHome(tcp));
    if (refusesFrame(rel, tcp, axes[count - 1].node)) return null;
    rel.decompose(pos, quat, scl);
    tcpLocalOffset = [pos.x, pos.y, pos.z];
    tcpLocalRot = [quat.x, quat.y, quat.z, quat.w];
  }

  const chain: JointChainParams = { axisHomePos, axisHomeRot, axisDir, tcpLocalOffset, tcpLocalRot };
  if (serial) {
    const params: SerialChainParams = Object.assign(chain, {
      axisCount: count,
      axisKind: Uint8Array.from(axes, d => isRotation(d.Direction) ? 0 : 1),
      linearChainUnitsPerMm: new Float64Array(count),
    });
    refreshLinearChainUnits(root, axes, params);
  }
  if (anyLimits) {
    const lower = new Float64Array(count);
    const upper = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      lower[i] = axes[i].UseLimits ? axes[i].LowerLimit : isRotation(axes[i].Direction) ? -360 : -Infinity;
      upper[i] = axes[i].UseLimits ? axes[i].UpperLimit : isRotation(axes[i].Direction) ? 360 : Infinity;
    }
    chain.jointLimits = { lower, upper };
  }
  return chain;
}

/** Used before a chain exists, including probes that cannot refresh live matrices. */
export function isSerialAxisCount(count: number): boolean {
  return count === 3 || count === 4 || count === 5 || count === 7;
}

/** SCARA controls position and yaw around one common (possibly reversed) axis. */
export function isScaraChain(chain: JointChainParams): chain is SerialChainParams & { axisCount: 4 } {
  if (!isSerialChain(chain) || chain.axisCount !== 4
    || !['0,0,1,0', '0,0,0,1', '1,0,0,0'].includes(Array.from(chain.axisKind).join(','))) return false;
  const home = chainFk(chain, [0, 0, 0, 0]);
  let common: Vec3 | null = null;
  for (let i = 0; i < chain.axisCount; i++) {
    const dir = quatRotate(home.frames[i].quat, Array.from(chain.axisDir.slice(i * 3, i * 3 + 3)) as Vec3);
    if (!common) common = dir;
    const angle = angleBetweenDeg(common, dir);
    if (Math.min(angle, 180 - angle) > SCARA_PARALLEL_TOLERANCE_DEG) return false;
  }
  return true;
}

const _linearDir = new Vector3(), _linearQuat = new Quaternion();
const _linearParentToBase = new Matrix4(), _linearBaseInverse = new Matrix4();

/** Refresh physical mm conversion and the Offset already folded into each P home. */
export function refreshLinearChainUnits(root: Object3D, axes: readonly RVDrive[], chain: SerialChainParams): void {
  refreshWorldMatrix(root);
  _linearBaseInverse.copy(root.matrixWorld).invert();
  for (let i = 0; i < axes.length; i++) {
    if (chain.axisKind[i] !== 1) continue;
    const drive = axes[i];
    if (drive.node.parent) refreshWorldMatrix(drive.node.parent);
    const offset = drive.positionToLocalOffset(1);
    drive.getAxis(_linearDir).applyQuaternion(drive.getHomeLocalQuaternion(_linearQuat));
    _linearParentToBase.copy(_linearBaseInverse);
    if (drive.node.parent) _linearParentToBase.multiply(drive.node.parent.matrixWorld);
    const e = _linearParentToBase.elements;
    const x = _linearDir.x, y = _linearDir.y, z = _linearDir.z;
    const previous = chain.linearChainUnitsPerMm[i];
    const next = offset * Math.hypot(
      e[0] * x + e[4] * y + e[8] * z,
      e[1] * x + e[5] * y + e[9] * z,
      e[2] * x + e[6] * y + e[10] * z,
    );
    chain.linearChainUnitsPerMm[i] = next;
    // The first refresh initializes the factor after computePoseTransform(0)
    // has already included Offset. Later scale edits must also update that
    // command-zero displacement, not only the coefficient for commanded mm.
    if (previous !== 0 && next !== previous && drive.Offset !== 0) {
      _linearDir.fromArray(chain.axisDir, i * 3)
        .applyQuaternion(_linearQuat.fromArray(chain.axisHomeRot, i * 4))
        .multiplyScalar(drive.Offset * (next - previous));
      chain.axisHomePos[i * 3] += _linearDir.x;
      chain.axisHomePos[i * 3 + 1] += _linearDir.y;
      chain.axisHomePos[i * 3 + 2] += _linearDir.z;
    }
  }
}
