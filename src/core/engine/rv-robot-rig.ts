// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-rig.ts — derive a `RobotIK` rig from a robot's scene graph (plan-773
 * Phase 2, decision E5).
 *
 * ## The problem this exists for
 *
 * Rigging a robot by hand means setting seven fields on a component that cannot
 * be added through the generic component route at all (`RobotIK` is not
 * `authorable`), four of which — `a1`, `a2`, `b`, `c1`, `c2`, `c3`, `c4` — are
 * kinematic constants nobody has in their head. Measured on the ONE robot the
 * public library ships, `public/library/Robots/FanucCRX-10iA-L.glb`: it carries
 * nine `Drive`s and **no** `RobotIK`, no `WristType`, no `ToolOffset`, no OPW
 * parameter whatsoever. So for the robot every user meets first, there is no
 * library definition to read the parameters from, and derivation is not the
 * fallback — it is the only path.
 *
 * ## E5 lifted for the library CRX (Thomas, 2026-10-25)
 *
 * That paragraph describes the asset as it was when this module was written.
 * Thomas decided the library robot ships with a logical robot definition
 * instead of a random axis sweep, so `scripts/author-robot-ik.mjs` now WRITES a
 * `RobotIK` (plus a demo `IKPath`, switched off) into the asset — and it writes
 * it with THIS module: it bundles this file and runs `deriveSerialAxisChain` →
 * `chainFromDerivation` → `measureWristType` / `estimateOpwFromChain` →
 * `buildRobotIkRigFields` on the authored tree, exactly what `ik.robot.rig`
 * runs in the browser. There is still one home for the numbers (this
 * derivation); the asset carries its result. Every other robot — a CAD import,
 * a customer model — still gets rigged by derivation at runtime.
 *
 * ## What is MEASURED and what is INFERRED
 *
 * That distinction is the whole point of this module, and {@link OpwEstimate}
 * carries it per field, because an estimate that presents itself as a
 * measurement is worse than no estimate (E5).
 *
 * MEASURED — read straight off the home-pose scene graph, exact:
 *   `c1` axis1→axis2 along the base axis · `a1` the same offset, perpendicular ·
 *   `c2` |axis2→axis3| · `c3`/`a2` the axis3→wrist vector decomposed along and
 *   across the forearm axis · `c4` wrist→flange along the tool axis ·
 *   `b` the lateral offset of the arm plane · geometric toolOffset axis-6→TCP,
 *   in glTF axis-6-local metres, converted by the writer to RobotIK.ToolOffset
 *   in TCP-local Unity metres · `WristType`, from the distance between the wrist
 *   point and the axis-6 line.
 *
 * INFERRED — one value, by a stated rule, with the measurement it rests on
 * reported next to it: `ElbowInUnityX`, from whether the upper arm at the home
 * pose runs along the base axis or across it.
 *
 * ## Why an approximate OPW is the RIGHT answer for a cobot
 *
 * The OPW model describes a spherical wrist: axes 4, 5 and 6 meeting in one
 * point. A cobot's do not — on the CRX, axis 6 passes 150 mm beside the wrist
 * point — and no choice of `a1..c4` can express that. This is not a weakness of
 * the derivation, it is the model, and it costs nothing where it matters:
 *
 * - `WristType: 'NonSpherical'` routes the solve to `solveCobot`, which works
 *   from the derived {@link JointChainParams} — the exact scene graph — and uses
 *   the OPW parameters only as the analytic cold-start seed
 *   (`CobotSolveOpts.opw`). An approximate seed converges; it does not lie.
 * - `WristType: 'Spherical'` routes to `solvePieper`, which also requires an
 *   ortho-parallel arm, an orthogonal wrist and a verified command mapping.
 *   Wrist intersection alone does not prove that OPW can describe the chain.
 *
 * The estimate therefore reports `unrepresentableOffsetMm`, and a caller that
 * sees a non-zero value together with `'NonSpherical'` is looking at the
 * expected case, not a defect. {@link OpwEstimate.confidence} says which.
 */

import type { Object3D } from 'three';
import { Quaternion, Vector3 } from 'three';
import type { RVDrive } from './rv-drive';
import type { ParentOf } from './rv-kinematic-logical-parents';
import type { NodeRegistry } from './rv-node-registry';
import type { JointChainParams, OpwParams, SerialChainParams } from './rv-ik-solver';
import { isSerialChain, opwRoundTripFailure } from './rv-ik-solver';
import { identityIdOf } from './rv-decode-identity';
import { DriveDirection, isRotation, mirrorPositionGltfUnity } from './rv-coordinate-utils';
import { deriveOpwAdapter } from './rv-opw-adapter';
import {
  angleBetweenDeg, type Vec3, vecCross, vecDot, vecLength, vecNormalize, vecRejectFrom, vecSub,
} from './rv-robot-fk';

// Preserve the authoring API while runtime consumers import the chain leaf directly.
import { chainFromAxisDrives, chainGeometry as sixAxisGeometry, isSerialAxisCount, robotChainFrameFailure, type ChainGeometry, type RobotChainFrameRefusal } from './rv-robot-chain';
export { chainFromAxisDrives, closestPointBetweenLines, distancePointToLine,
  isScaraChain, refreshLinearChainUnits, type ChainGeometry } from './rv-robot-chain';

/** Below this, two directions count as the same axis / two points as one point. */
const PARALLEL_TOLERANCE_DEG = 1;
/** Below this (meters) a measured offset counts as zero — 1 mm, the export's own precision. */
const ZERO_OFFSET_M = 1e-3;

// ─── Serial chain discovery ──────────────────────────────────────────────

/** What {@link deriveSerialAxisChain} found, or why it found nothing usable. */
export interface SerialChainDerivation {
  /** All drives whose home transforms contribute to the physical authored tree. */
  homeDrives?: readonly RVDrive[];
  /** Ordered drives on the logical base-to-TCP path. */
  axes: RVDrive[];
  /** The TCP node, when the rig has one (a robot without is the flange case). */
  tcp: Object3D | null;
  /** How the TCP was identified — so a caller can see it was not guessed blindly. */
  tcpReason: 'named-tcp' | 'name-contains-tcp' | 'none';
  /** Null on success; otherwise the reason, in the wording the Problems panel uses. */
  failure: string | null;
  /** Every rotary drive seen, even when the chain was rejected — for the report. */
  rotaryCandidates: Object3D[];
  /** All non-rotary candidates, including any P axis selected for the chain. */
  nonRotaryCandidates: Object3D[];
}

/** `node` is `ancestor` itself or below it. */
function isDescendantOf(node: Object3D, ancestor: Object3D, parentOf: ParentOf): boolean {
  const seen = new Set<Object3D>();
  let a: Object3D | null = node;
  while (a) {
    if (seen.has(a)) throw new Error('Kinematic logical hierarchy contains a cycle.');
    seen.add(a);
    if (a === ancestor) return true;
    a = parentOf(a);
  }
  return false;
}

/** Depth of `node` below `root` (root = 0), or -1 when it is not below it. */
function depthBelow(node: Object3D, root: Object3D, parentOf: ParentOf): number {
  const seen = new Set<Object3D>();
  let d = 0;
  let a: Object3D | null = node;
  while (a) {
    if (seen.has(a)) throw new Error('Kinematic logical hierarchy contains a cycle.');
    seen.add(a);
    if (a === root) return d;
    a = parentOf(a);
    d++;
  }
  return -1;
}

/**
 * Find the drive sequence along the logical base-to-TCP path, including P axes.
 * Without a TCP use the last rotary joint, or the last slide on a Cartesian rig.
 * Drives below the TCP or in side branches do not participate. A sheared or
 * degenerate relative frame fails with the node named.
 */
export function deriveSerialAxisChain(
  root: Object3D,
  drives: readonly RVDrive[],
  parentOf: ParentOf = n => n.parent,
): SerialChainDerivation {
  try {
    // Validate even overrides outside the selected axes before discovery.
    root.traverse(node => { depthBelow(node, root, parentOf); });
    return deriveSerialAxisChainChecked(root, drives, parentOf);
  } catch (error) {
    return { axes: [], tcp: null, tcpReason: 'none', rotaryCandidates: [], nonRotaryCandidates: [],
      failure: error instanceof Error ? error.message : String(error) };
  }
}

function deriveSerialAxisChainChecked(root: Object3D, drives: readonly RVDrive[], parentOf: ParentOf): SerialChainDerivation {
  const rotary: RVDrive[] = [];
  const nonRotaryCandidates: Object3D[] = [];
  for (const d of drives) {
    if (!isDescendantOf(d.node, root, parentOf)) continue;
    if (isRotation(d.Direction)) rotary.push(d);
    else nonRotaryCandidates.push(d.node);
  }
  rotary.sort((a, b) => depthBelow(a.node, root, parentOf) - depthBelow(b.node, root, parentOf));
  const rotaryCandidates = rotary.map((d) => d.node);

  const base = {
    homeDrives: drives,
    tcp: null as Object3D | null,
    tcpReason: 'none' as SerialChainDerivation['tcpReason'],
    rotaryCandidates,
    nonRotaryCandidates,
  };

  // The logical base-to-TCP path is authoritative, including a leading P axis.
  // Without a TCP, stop at the last revolute joint, before any gripper fingers.
  const tcp = findTcpNode(root, root, parentOf);
  const candidates = rotary.length ? rotary : drives.filter(d => d.Direction !== DriveDirection.Virtual
    && isDescendantOf(d.node, root, parentOf)).sort((a, b) => depthBelow(a.node, root, parentOf) - depthBelow(b.node, root, parentOf));
  const endpoint = tcp?.node ?? candidates.at(-1)?.node;
  const axes = endpoint ? drives.filter(d => d.Direction !== DriveDirection.Virtual
    && isDescendantOf(d.node, root, parentOf) && isDescendantOf(endpoint, d.node, parentOf)) : [];
  axes.sort((a, b) => depthBelow(a.node, root, parentOf) - depthBelow(b.node, root, parentOf));
  const result: Omit<SerialChainDerivation, 'failure'> = { ...base, axes, tcp: tcp?.node ?? null, tcpReason: tcp?.reason ?? 'none' };
  // With no TCP, unrelated candidate branches are ambiguous.
  if (!tcp && candidates.some(d => !axes.includes(d))) {
    return { ...result, failure: 'The drives are siblings rather than a serial chain; each axis must be nested inside the previous one.' };
  }
  const sequence = axes.map(d => isRotation(d.Direction) ? 'R' : 'P').join(',');
  if (axes.length === 6 && axes.every(d => isRotation(d.Direction))) {
    // Build the home chain only to name a sheared/degenerate frame (component-model
    // rule 10, same guard as the serial branch). Any other outcome is unchanged:
    // an accepted or otherwise unbuildable 6R chain still derives without failure,
    // and a throw of this diagnostic build never turns into a derivation failure.
    const refusal: Partial<RobotChainFrameRefusal> = {};
    let chain: ReturnType<typeof chainFromAxisDrives> = null;
    try {
      chain = chainFromAxisDrives(root, axes, result.tcp, drives, refusal);
    } catch {
      return { ...result, failure: null };
    }
    if (!chain && refusal.code && refusal.node && refusal.reason) {
      return { ...result, failure: robotChainFrameFailure(refusal.node, refusal.reason) };
    }
    return { ...result, failure: null };
  }
  if (axes.length < 3) {
    return { ...result, failure: `Found ${rotary.length} rotary drive(s); a supported robot needs at least 3 serial axes.` };
  }
  if (isSerialAxisCount(axes.length)) {
    // A broken parent can leave a supported-looking suffix of a longer robot.
    if (parentOf.unresolved?.size) {
      for (let node: Object3D | null = endpoint ?? null; node && node !== root; node = parentOf(node)) {
        if (parentOf.unresolved.has(node)) {
          return { ...result, failure: `The kinematic parent of "${node.name}" could not be resolved.` };
        }
      }
    }
    const refusal: Partial<RobotChainFrameRefusal> = {};
    const chain = chainFromAxisDrives(root, axes, result.tcp, drives, refusal);
    if (chain) return { ...result, failure: null };
    if (refusal.code && refusal.node && refusal.reason) {
      return { ...result, failure: robotChainFrameFailure(refusal.node, refusal.reason) };
    }
  }
  return { ...result, failure: `kinematics not supported yet: ${sequence || '(no axes)'}` };
}

/**
 * The TCP node below the chosen logical root.
 *
 * Exact name `TCP` first, a name CONTAINING "tcp" second, nothing third — and
 * the caller is told which, because "I picked the only node whose name mentions
 * TCP" and "the file names its TCP" are different claims. A robot without one
 * is the documented flange-plus-`ToolOffset` rig, not a defect.
 */
function findTcpNode(root: Object3D, axis6: Object3D, parentOf: ParentOf): { node: Object3D; reason: 'named-tcp' | 'name-contains-tcp' } | null {
  let exact: Object3D | null = null;
  let fuzzy: Object3D | null = null;
  let searchRoot = root;
  while (searchRoot.parent) searchRoot = searchRoot.parent;
  searchRoot.traverse((n) => {
    if (n === axis6 || !isDescendantOf(n, axis6, parentOf)) return;
    const name = n.name ?? '';
    if (!exact && name.toUpperCase() === 'TCP') exact = n;
    else if (!fuzzy && name.toUpperCase().includes('TCP')) fuzzy = n;
  });
  if (exact) return { node: exact, reason: 'named-tcp' };
  if (fuzzy) return { node: fuzzy, reason: 'name-contains-tcp' };
  return null;
}

// ─── Geometry measured off the derived chain ─────────────────────────────

/** One measured geometric quantity, with the name the report shows. */
export interface ChainMeasurement {
  /** What was measured, e.g. `axis2-axis3-length`. */
  name: string;
  /** The value, in the unit `unit` names. */
  value: number;
  unit: 'm' | 'mm' | 'deg';
  /** What it means, in one sentence — the report is read by people, not only by agents. */
  note: string;
}

// ─── Wrist type ──────────────────────────────────────────────────────────

/** Generators can run the same measurement pipeline on rigs without a 6R wrist. */
export function chainGeometry(chain: SerialChainParams): null;
export function chainGeometry(chain: JointChainParams): ChainGeometry;
export function chainGeometry(chain: JointChainParams): ChainGeometry | null {
  return isSerialChain(chain) ? null : sixAxisGeometry(chain);
}

/** The measured verdict on the wrist, with the number it rests on. */
export interface WristVerdict {
  wristType: 'Spherical' | 'NonSpherical';
  /** An explicit rig command override remains authored intent, even if OPW is rejected. */
  overridden?: true;
  /** Distance from the wrist point to the axis-6 line, in mm. 0 ⇒ spherical. */
  offsetMm: number;
  /** The one-sentence justification, for the MCP answer and the report. */
  evidence: string;
}

/**
 * Decide `WristType` by MEASUREMENT, not by the schema default.
 *
 * A spherical wrist is defined by axes 4, 5 and 6 meeting in one point. Axes 4
 * and 5 are taken as given (their closest approach is the wrist point, and its
 * `wristLineGapM` is reported when they miss each other); the question is
 * whether axis 6 passes through it. On the library CRX it passes 150 mm beside
 * it, which is why that robot MUST be rigged `'NonSpherical'`: the schema
 * default is `'Spherical'`, and a cobot solved analytically with a spherical
 * model is the silent wrong answer `robot-ik-wrist-type-missing` warns about.
 */
export function measureWristType(geom: null): null;
export function measureWristType(geom: ChainGeometry): WristVerdict;
export function measureWristType(geom: ChainGeometry | null): WristVerdict | null;
export function measureWristType(geom: ChainGeometry | null): WristVerdict | null {
  if (!geom) return null;
  const offsetMm = geom.wristToAxis6M * 1000;
  const spherical = geom.wristToAxis6M <= ZERO_OFFSET_M;
  return {
    wristType: spherical ? 'Spherical' : 'NonSpherical',
    offsetMm,
    evidence: spherical
      ? `Axes 4, 5 and 6 meet within ${offsetMm.toFixed(2)} mm, so the wrist is spherical `
        + 'subject to the OPW arm and orthogonality checks in the parameter estimate.'
      : `Axis 6 passes ${offsetMm.toFixed(1)} mm beside the point where axes 4 and 5 meet, so the wrist `
        + 'is NOT spherical. The rig is set to NonSpherical, which routes the solve to the numerical '
        + 'cobot solver over the derived joint chain (Pro tier) instead of the analytic OPW model.',
  };
}

// ─── OPW estimation ──────────────────────────────────────────────────────

/** Where one OPW field's value came from. */
export type OpwFieldSource = 'measured' | 'measured-zero' | 'inferred';

/** The confidence verdict of a whole estimate. */
export type OpwConfidence = 'exact' | 'seed-only';

/** OPW parameters with their provenance — never a bare number set (E5). */
export interface OpwEstimate {
  /** The parameters, ready for `RobotIK` extras and `solvePieper`. */
  params: OpwParams;
  /** Geometric tool offset — axis-6→TCP in glTF axis-6-local metres. */
  // This estimate stays in the chain frame; the RobotIK writer rotates it into
  // TCP-local Unity coordinates, preserving the serialized metre unit.
  toolOffset: Vec3;
  /** Per field: measured off the chain, measured as zero, or inferred by a rule. */
  sources: Record<'a1' | 'a2' | 'b' | 'c1' | 'c2' | 'c3' | 'c4' | 'ElbowInUnityX', OpwFieldSource>;
  /**
   * `'exact'` — the OPW model describes this robot and these values reproduce
   * its geometry. `'seed-only'` — the robot has geometry OPW cannot express
   * (see {@link unrepresentableOffsetMm}); the values are a valid cold-start
   * seed for the cobot solver and nothing more.
   */
  confidence: OpwConfidence;
  /** Runtime-only reason a geometrically spherical wrist cannot use the analytic model. */
  analyticRejection?: string;
  /** Geometry the OPW model cannot carry, in mm. 0 for a spherical wrist. */
  unrepresentableOffsetMm: number;
  /** Everything that was measured, named — the audit trail of the numbers above. */
  measurements: ChainMeasurement[];
  /** The assumptions of the OPW model and how far this robot deviates from each. */
  assumptions: ChainMeasurement[];
  /** One paragraph a human can read instead of the tables. */
  summary: string;
}

/**
 * Derive OPW parameters from the measured chain geometry.
 *
 * Every length below is a projection of a measured inter-axis vector onto a
 * measured axis direction, so each is a number taken off the robot rather than
 * a fit. The `sources` map records which; `confidence` records whether the
 * model can carry the result at all.
 */
export function estimateOpwFromChain(chain: SerialChainParams, elbowHint?: boolean): null;
export function estimateOpwFromChain(chain: JointChainParams, elbowHint?: boolean): OpwEstimate;
export function estimateOpwFromChain(chain: JointChainParams, elbowHint?: boolean): OpwEstimate | null {
  if (isSerialChain(chain)) return null;
  const geom = chainGeometry(chain);
  const [p1, p2, p3] = geom.origins;
  const d1 = geom.directions[0];
  const d2 = geom.directions[1];
  const d3 = geom.directions[2];
  const d4 = geom.directions[3];
  const d6 = geom.directions[5];

  // ── Why every length below is a MAGNITUDE ───────────────────────────────
  //
  // A projection onto an axis direction is signed, and the sign is useless
  // here: `axisDir` carries the drive's ROTATION SENSE (`directionToGltfAxis`
  // plus `ReverseDirection`), not the direction the arm extends in. On the
  // library CRX the forearm's axis-4 drive is `RotationX` with
  // `ReverseDirection: true`, so its direction points AGAINST the forearm and a
  // signed `c3` came out as -0.54 m for a 540 mm forearm.
  //
  // So each length is taken as the distance along the axis LINE, oriented by the
  // arm itself. The cost is real and is reported in `assumptions`: a robot whose
  // OPW `a2` or `b` is genuinely negative cannot be told from one where it is
  // positive by geometry alone, and needs that sign set by hand.

  // c1 / a1 — axis 1 to axis 2, split along and across the base axis.
  const v12 = vecSub(p2, p1);
  const c1 = Math.abs(vecDot(v12, d1));
  const a1Vec = vecRejectFrom(v12, d1);
  const a1 = vecLength(a1Vec);

  // c2 — the upper arm. Measured as the plain distance axis2→axis3, which is
  // what OPW's c2 is for a robot whose axes 2 and 3 are parallel (checked below).
  const v23 = vecSub(p3, p2);
  const c2 = vecLength(v23);

  // c3 / a2 — axis 3 to the wrist point, split along and across the forearm
  // axis (axis 4). This is exactly OPW's split: c3 runs along the forearm, a2
  // is the elbow's perpendicular offset.
  const v3w = vecSub(geom.wrist, p3);
  const c3 = Math.abs(vecDot(v3w, d4));
  const a2Vec = vecRejectFrom(v3w, d4);
  const a2 = vecLength(a2Vec);

  // c4 — the wrist point to the flange, along the tool axis. Whatever is left
  // perpendicular is the offset OPW cannot carry (the cobot case).
  const vwf = vecSub(geom.flange, geom.wrist);
  const c4 = Math.abs(vecDot(vwf, d6));
  const unrepresentable = vecLength(vecRejectFrom(vwf, d6));

  // b — the lateral offset of the arm from the base axis.
  //
  // The arm plane's normal IS the axis-2 direction: axes 2 and 3 are parallel
  // and both perpendicular to the plane the arm swings in. Taking it from
  // `d2` rather than from `cross(baseAxis, upperArm)` matters, because that
  // cross product DEGENERATES for the common robot whose upper arm points
  // straight up at the home pose (the two are parallel, the cross product is
  // zero, and `b` would come out 0 by accident rather than by measurement).
  const planeNormal = vecNormalize(d2);
  const b = vecLength(planeNormal) > 0 ? Math.abs(vecDot(vecSub(geom.wrist, p1), planeNormal)) : 0;

  // ElbowInUnityX — the ONE inferred value. It flips the 90° offset the Pieper
  // core applies to joint 3, which corresponds to whether the upper arm at the
  // home pose runs ALONG the base axis (arm up) or ACROSS it (arm forward).
  const upperArmToBaseDeg = vecLength(v23) > ZERO_OFFSET_M ? angleBetweenDeg(v23, d1) : 0;
  const elbowInUnityX = elbowHint ?? (Math.abs(upperArmToBaseDeg - 90) < 45);

  const src = (value: number): OpwFieldSource => (Math.abs(value) <= ZERO_OFFSET_M ? 'measured-zero' : 'measured');

  const measurements: ChainMeasurement[] = [
    { name: 'c1', value: c1, unit: 'm', note: 'Axis 1 to axis 2, measured along the base axis.' },
    { name: 'a1', value: a1, unit: 'm', note: 'Axis 1 to axis 2, measured across the base axis.' },
    { name: 'c2', value: c2, unit: 'm', note: 'Distance from axis 2 to axis 3 (the upper arm).' },
    { name: 'c3', value: c3, unit: 'm', note: 'Axis 3 to the wrist point, along the forearm axis.' },
    { name: 'a2', value: a2, unit: 'm', note: "Axis 3 to the wrist point, across the forearm axis (the elbow's offset)." },
    { name: 'c4', value: c4, unit: 'm', note: 'Wrist point to the flange, along the tool axis.' },
    { name: 'b', value: b, unit: 'm', note: 'Lateral offset of the arm plane from the base axis.' },
    {
      name: 'toolOffsetLength', value: vecLength(geom.toolOffset), unit: 'm',
      note: 'Axis 6 to TCP length, measured in glTF axis-6-local metres; RobotIK.ToolOffset stores the displacement in TCP-local Unity coordinates.',
    },
    {
      name: 'upperArmToBaseAngle', value: upperArmToBaseDeg, unit: 'deg',
      note: 'Angle between the upper arm and the base axis at the home pose — what ElbowInUnityX is inferred from.',
    },
  ];

  const assumptions: ChainMeasurement[] = [
    {
      name: 'axis2-axis3-parallel', value: Math.min(angleBetweenDeg(d2, d3), 180 - angleBetweenDeg(d2, d3)),
      unit: 'deg', note: 'OPW assumes axes 2 and 3 are parallel. This is how far this robot is from that.',
    },
    {
      name: 'axis1-axis2-perpendicular', value: Math.abs(angleBetweenDeg(d1, d2) - 90),
      unit: 'deg', note: 'OPW assumes axis 1 is perpendicular to axis 2. Deviation.',
    },
    {
      name: 'wrist-axis4-axis5-gap', value: geom.wristLineGapM * 1000,
      unit: 'mm', note: 'How far the axis-4 and axis-5 lines miss each other. OPW assumes they meet.',
    },
    {
      name: 'wrist-axis6-offset', value: geom.wristToAxis6M * 1000,
      unit: 'mm', note: 'How far axis 6 passes beside the wrist point. OPW assumes 0 (spherical wrist).',
    },
    {
      name: 'parameter-signs-not-derivable', value: Math.max(a2, Math.abs(b)) * 1000,
      unit: 'mm',
      note: 'Every length is reported as a MAGNITUDE: a drive direction encodes a rotation sense, not the '
        + 'direction the arm extends in, so no sign can be read off the scene graph. This is the largest '
        + 'offset whose sign is therefore unknown (a2 and b) — 0 means nothing is affected. A robot whose '
        + 'OPW a2 or b is genuinely negative needs that sign set by hand.',
    },
  ];

  const approximatelyOpw = unrepresentable <= ZERO_OFFSET_M
    && geom.wristLineGapM <= ZERO_OFFSET_M
    && assumptions[0].value <= PARALLEL_TOLERANCE_DEG;
  // Wrist intersection alone proves neither the ortho-parallel arm nor a valid
  // mapping of command angles. Share the runtime gate, including its 64 full-chain
  // FK probes (< 0.01 mm / 0.01 deg), without loading an inverse solver to author a rig.
  const adapter = unrepresentable <= ZERO_OFFSET_M ? deriveOpwAdapter(chain) : null;
  const analyticRejection = adapter
    ? ('rejected' in adapter ? adapter.rejected : opwRoundTripFailure(chain, adapter) ?? undefined) : undefined;
  const exact = approximatelyOpw && !analyticRejection;

  return {
    params: { a1, a2, b, c1, c2, c3, c4, elbowInUnityX, toolOffset: [...geom.toolOffset] as Vec3 },
    toolOffset: [...geom.toolOffset] as Vec3,
    sources: {
      a1: src(a1), a2: src(a2), b: src(b), c1: src(c1), c2: src(c2), c3: src(c3), c4: src(c4),
      ElbowInUnityX: elbowHint === undefined ? 'inferred' : 'measured',
    },
    confidence: exact ? 'exact' : 'seed-only',
    ...(analyticRejection ? { analyticRejection } : {}),
    unrepresentableOffsetMm: unrepresentable * 1000,
    measurements,
    assumptions,
    summary: exact
      ? 'Every OPW parameter was measured off this robot\'s own joint chain and the OPW model '
        + 'describes it within 1 mm and 1 deg, so the analytic solve is exact. ElbowInUnityX is the one '
        + 'INFERRED value (from the home-pose arm direction) — verify it with web_query("ik.robot.verifyFk", {path}).'
      : analyticRejection
        ? `Analytic OPW rejected: ${analyticRejection}. The rig proposes NonSpherical and uses the exact `
          + 'joint chain with the numerical solver. The measured OPW parameters are a cold-start SEED only; '
          + 'a spherical wrist alone does not make the arm OPW-representable. ElbowInUnityX is inferred.'
      : `Every OPW parameter was measured off this robot's own joint chain, but the OPW model cannot `
        + `carry all of its geometry: ${(unrepresentable * 1000).toFixed(1)} mm of the wrist offset has no `
        + 'OPW equivalent. These values are therefore a valid cold-start SEED for the numerical cobot '
        + 'solver (which works from the exact joint chain, not from these numbers) and must not be read as '
        + 'a kinematic datasheet. ElbowInUnityX is inferred, not measured.',
  };
}

// ─── The rig payload ─────────────────────────────────────────────────────

/** A stored rv-ODT reference in the form the inspector writes (path form). */
export interface StoredComponentRef {
  type: 'ComponentReference';
  path: string;
  componentType: string;
}

/** The `RobotIK` extras block a rig consists of, ready to be written. */
export interface RobotIkRigFields {
  Axis: StoredComponentRef[];
  TCP?: { address: string } | string;
  WristType?: 'Spherical' | 'NonSpherical';
  TcpOrientationSource: 'TcpNode';
  ToolOffsetConvention: 'tcp-local';
  ElbowInUnityX?: boolean;
  DrawGizmos: boolean;
  a1?: number; a2?: number; b?: number;
  c1?: number; c2?: number; c3?: number; c4?: number;
  ToolOffset?: { x: number; y: number; z: number };
}

/**
 * Build the `RobotIK` extras block.
 *
 * Axis references are converted to addresses on save. TCP uses its authored
 * identity directly: a merged TCP can survive the bake without a display path
 * (node-identity 1/4). Legacy test trees without ids still use the save converter.
 */
export function buildRobotIkRigFields(
  registry: NodeRegistry,
  derivation: SerialChainDerivation,
  estimate?: OpwEstimate | null,
  wrist?: WristVerdict | null,
): RobotIkRigFields | { error: string } {
  const axisPaths: string[] = [];
  for (const d of derivation.axes) {
    const path = registry.getPathForNode(d.node);
    if (!path) {
      return {
        error: `The axis node "${d.node.name || '(unnamed)'}" has no registry path, so no reference can name it. `
          + 'In a baked model only claimed nodes are addressable — rig this robot in the asset editor.',
      };
    }
    axisPaths.push(path);
  }
  if (derivation.failure) return { error: derivation.failure };
  if (derivation.axes.length === 6 && (!estimate || !wrist)) return { error: 'A 6R rig requires measured wrist and OPW parameters.' };
  const fields: RobotIkRigFields = {
    Axis: axisPaths.map((path) => ({ type: 'ComponentReference', path, componentType: 'Drive' })),
    TcpOrientationSource: 'TcpNode',
    ToolOffsetConvention: 'tcp-local',
    DrawGizmos: true,
  };
  // Unity SetTCP stores the A6->TCP displacement in TCP orientation, in Unity
  // coordinates and metres. Derive it at drive-value zero, so jogging, a rotated
  // TCP and a moved placement cannot change the value written to the file.
  const chain = estimate && wrist && derivation.axes.length === 6
    ? chainFromDerivation(derivation.axes[0].node, derivation) : null;
  if (estimate && wrist && derivation.axes.length === 6 && !chain) {
    return { error: 'The home chain cannot be measured for TCP-local ToolOffset.' };
  }
  const tcpLocalOffset = chain
    ? new Vector3(...chain.tcpLocalOffset).applyQuaternion(new Quaternion(...chain.tcpLocalRot).invert()).toArray() as Vec3
    : [0, 0, 0] as Vec3;
  mirrorPositionGltfUnity(tcpLocalOffset);
  if (estimate && wrist && derivation.axes.length === 6) Object.assign(fields, {
    WristType: !wrist.overridden && estimate.confidence === 'seed-only' ? 'NonSpherical' : wrist.wristType,
    ElbowInUnityX: estimate.params.elbowInUnityX,
    a1: estimate.params.a1, a2: estimate.params.a2, b: estimate.params.b,
    c1: estimate.params.c1, c2: estimate.params.c2, c3: estimate.params.c3, c4: estimate.params.c4,
    ToolOffset: { x: tcpLocalOffset[0], y: tcpLocalOffset[1], z: tcpLocalOffset[2] },
  });
  if (derivation.tcp) {
    const tcpId = identityIdOf(derivation.tcp);
    const tcpPath = registry.getPathForNode(derivation.tcp);
    if (tcpId) fields.TCP = { address: `#${tcpId}` };
    else if (tcpPath) fields.TCP = tcpPath;
    else return { error: 'The TCP has neither an authored identity nor a registry path.' };
  }
  return fields;
}

/** Drive kind for rig reports. */
export function driveKindOf(dir: DriveDirection): 'rotary' | 'linear' | 'virtual' {
  if (isRotation(dir)) return 'rotary';
  return dir === DriveDirection.Virtual ? 'virtual' : 'linear';
}

// ─── The joint chain of a not-yet-rigged robot ───────────────────────────

/**
 * Build the same home chain used by RVRobotIK, before a rig has been authored.
 * Relative translations retain their physical scale; drive directions come
 * from the shared coordinate table, including ReverseDirection.
 */
export function chainFromDerivation(root: Object3D, derivation: SerialChainDerivation): JointChainParams | null {
  if (derivation.failure) return null;
  return chainFromAxisDrives(root, derivation.axes, derivation.tcp, derivation.homeDrives);
}
