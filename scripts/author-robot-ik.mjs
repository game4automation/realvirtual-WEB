// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * author-robot-ik.mjs — give the library robot a LOGICAL robot definition:
 * a `RobotIK` rig and a demo `IKPath`, instead of the random axis sweep.
 *
 *   node scripts/author-robot-ik.mjs [--check] [--no-catalog] [--rig-only]
 *
 * `--check` derives, solves and prints everything without touching the file.
 * `--rig-only` derives and replaces only the robot root's `RobotIK`, leaving
 * paths, targets, drives, document metadata and the catalog unchanged. Combined
 * with `--check`, it derives and prints the rig without solving or writing.
 *
 * ## Decision (Thomas, 2026-10-25) — plan-773 E5 is lifted for this asset
 *
 * Until now `public/library/Robots/FanucCRX-10iA-L.glb` deliberately carried NO
 * `RobotIK` (plan-773 E5: "the rig is derived in the browser") and swept its six
 * axes with `Drive_ErraticPosition` for the plan-492 benchmark. Thomas: "the
 * fanuc in the library should have a logical inverse kinematic definition and
 * not the erratic setup". So this script:
 *
 *   1. removes `Drive_ErraticPosition` from A1..A6 — the benchmark keeps its
 *      sweep in its OWN copy, `public/perf/Robots/FanucCRX-10iA-L-erratic.glb`
 *      (`scripts/build-perf-robot-asset.mjs`, never in the library catalog);
 *   2. writes `RobotIK` on the robot root with fields produced by the SAME
 *      derivation `web_robot_rig_from_library` runs in the browser
 *      (`deriveSerialAxisChain` → `chainFromDerivation` → `measureWristType` /
 *      `estimateOpwFromChain` → `buildRobotIkRigFields`, `rv-robot-rig.ts`).
 *      No number in it is typed by hand. The frame objection of the old
 *      `author-robot-physics.mjs` header (OPW measured Z-up in a Y-up asset) does
 *      not apply to these fields: the derivation measures along the base axis it
 *      FINDS, not along a fixed one;
 *   3. adds an `IKPath` `Robotpath` with five `IKTarget`s in front of the robot
 *      (-Z, where the arm points at home): Home, PickBefore, Pick, PlaceBefore, Place — the shape of the
 *      realvirtual reference rig in `DemoRobotIK.glb`. `StartPath` is FALSE (the
 *      start switch, default OFF), `LoopPath` true: a placed robot stands still at
 *      home until somebody switches the path on, so a document that drives the
 *      axes itself (the peg game's LogicStep sequence) is not fought.
 *
 * ## How the targets are made
 *
 * Every target is chosen as a GRIPPER pose (approach straight down, the tool
 * orientation the peg game uses — `toolQuat`), solved for its six joint angles
 * by the damped-least-squares solver of `solve-peg-game-poses.mjs` against the
 * asset's own `Drive` declarations, seeded from the previous target so the
 * cycle stays on one branch, and REQUIRED to land inside the drive limits. The
 * target node is then put exactly where forward kinematics of those angles puts
 * the `TCP` node — so the baked `AxisPos` reach the target pose by construction
 * and a build without the cobot solver (free tier: replay only) still runs the
 * path correctly.
 *
 * ## The TCP sits between the jaw pads (Thomas, 2026-12-09, plan-2669)
 *
 * The Unity demo puts the `TCP` node 60 mm in front of A6, on the flange of the
 * built-in Schunk EGH80 — so a taught point meant "flange", not "where the part
 * is held". Every run of this script first SEATS the TCP at the grip point,
 * measured from the finger meshes ({@link measureJawCentre}): the centre between
 * the two jaw pads (the innermost faces of the fingers that face each other, on
 * the distal half of the fingers), half way along the pad length. The `TCP` node
 * moves along its own axes by that offset and its children (the gripper) move
 * back by the same offset, so no geometry moves in the world. `RobotIK.ToolOffset`
 * is then DERIVED from the seated node as before (`buildRobotIkRigFields`), and
 * existing `Robotpath` targets (a `--rig-only` run on a finished file) follow the
 * TCP by the same offset, so their baked `AxisPos` still reach them. Idempotent:
 * a seated file measures an offset of 0 and is left as it is. Node paths, and
 * with them the seeded NodeIds, do not change.
 *
 * ## Joint limits on the drives (plan-2711 P3)
 *
 * The same seating step writes {@link JOINT_LIMITS} (TargetSpeed, Acceleration,
 * Jerk) onto A1..A6: a MotionGroup reads its per-axis PTP limits from them.
 * Idempotent as well.
 *
 * Re-running `perf-extract-robot-asset.mjs` + `author-robot-physics.mjs`
 * rebuilds the file without any of this; run this script after them, then
 * `build-perf-robot-asset.mjs`. `tests/robot-library-asset.node.test.ts`
 * fails if a step is forgotten.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { seedNodeIdsForFile } from '../src/core/engine/rv-node-id-seed.mjs';
import { readGlb, writeGlb } from './lib/rv-glb.mjs';
import { findByPath, createGroup } from './lib/rv-glb-nodes.mjs';
import { loadGlbAsThree } from './lib/rv-glb-three.mjs';
import { fk, readChain, solveRobust, toolQuat } from './solve-peg-game-poses.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

const FILE = 'public/library/Robots/FanucCRX-10iA-L.glb';
const R = 'FanucCRX-10iA-L';
const AXES = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'];
const PATH_NODE = 'Robotpath';

/**
 * The demo cycle, as GRIPPER-node positions in the robot frame (m, glTF Y up).
 * "In front" is -Z: A1's authored frame is turned 90 deg about Y, so at the
 * home pose the arm points along -Z. X 0.15 is the lateral wrist offset of the
 * CRX (axis 6 runs 150 mm beside the wrist point) — with it, Home solves to
 * A1 = 0 exactly. Pick and place sit 350 mm either side of that line, with a
 * 200 mm straight approach, all well inside the 1418 mm reach.
 */
export const DEMO_TARGETS = Object.freeze([
  { name: 'Home', pos: [0.15, 0.75, -0.55], interpolation: 'PointToPoint', speed: 1, wait: 0 },
  { name: 'PickBefore', pos: [0.5, 0.5, -0.6], interpolation: 'PointToPoint', speed: 1, wait: 0 },
  { name: 'Pick', pos: [0.5, 0.3, -0.6], interpolation: 'Linear', speed: 0.5, wait: 0.5 },
  { name: 'PlaceBefore', pos: [-0.2, 0.5, -0.6], interpolation: 'PointToPoint', speed: 1, wait: 0 },
  { name: 'Place', pos: [-0.2, 0.3, -0.6], interpolation: 'Linear', speed: 0.5, wait: 0.5 },
]);

/**
 * Yaw of the tool about the approach axis, degrees. -90 is the one of the four
 * quarter turns that keeps A4 at 0 and A6 small on every target (0 / 180 park A6
 * at 50-130 deg, +90 flips A4 to -180) — an operator's programme, not a solver's.
 */
export const TOOL_YAW_DEG = -90;

/**
 * Joint limits of the six robot drives (plan-2711 P3, D22): a MotionGroup takes
 * its PTP limits per axis from these drives (TargetSpeed, Acceleration, Jerk;
 * Acceleration and Jerk always, D9), so the library robot carries realistic
 * values instead of the generic 100 / 100 / 1000.
 * TargetSpeed (deg/s) = the FANUC CRX-10iA/L maximum joint speeds of the
 * official FANUC ROS 2 description (fanuc_description, joint limits: J1/J2
 * 2.094 rad/s = 120 deg/s, J3..J6 3.142 rad/s = 180 deg/s). That source carries
 * no acceleration or jerk: Acceleration 600 deg/s^2 and Jerk 6000 deg/s^3 are the
 * authored CRX joint dynamics, preserving the timing of placed CRX robots.
 */
export const JOINT_LIMITS = Object.freeze({
  A1: { TargetSpeed: 120, Acceleration: 600, Jerk: 6000 },
  A2: { TargetSpeed: 120, Acceleration: 600, Jerk: 6000 },
  A3: { TargetSpeed: 180, Acceleration: 600, Jerk: 6000 },
  A4: { TargetSpeed: 180, Acceleration: 600, Jerk: 6000 },
  A5: { TargetSpeed: 180, Acceleration: 600, Jerk: 6000 },
  A6: { TargetSpeed: 180, Acceleration: 600, Jerk: 6000 },
});

/** Write {@link JOINT_LIMITS} onto the A1..A6 drives. Idempotent; returns a log of the changes. */
export function applyJointLimits(json) {
  const log = [];
  let path = R;
  for (const a of AXES) {
    path += `/${a}`;
    const i = findByPath(json, path);
    const d = i === null ? undefined : json.nodes[i].extras?.realvirtual?.Drive;
    if (!d) throw new Error(`${FILE}: no Drive at "${path}"`);
    const changed = Object.entries(JOINT_LIMITS[a]).filter(([k, v]) => d[k] !== v);
    for (const [k, v] of changed) d[k] = v;
    if (changed.length) log.push(`${path}: Drive ${changed.map(([k, v]) => `${k} ${v}`).join(', ')}`);
  }
  return log;
}

// ─── The runtime derivation, imported from TypeScript ────────────────────────

/**
 * `rv-robot-rig.ts` bundled on the fly with esbuild (installed with Vite), so
 * this script runs the browser's derivation and not a transcription of it.
 * `three` stays external and resolves to the same package this script uses.
 */
async function importRobotRig() {
  const esbuild = await import('esbuild');
  const built = await esbuild.build({
    entryPoints: [resolve(ROOT, 'src/core/engine/rv-robot-rig.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    external: ['three'],
    // Vite's build defines: the release gates (rv-release-gate.ts) read them.
    // No tool port is registered in this script, so gated tool code stays off.
    define: { 'import.meta.env.MODE': '"production"', 'import.meta.env.DEV': 'false' },
    write: false,
    logLevel: 'silent',
  });
  const dir = resolve(ROOT, 'node_modules/.cache/rv-scripts');
  await mkdir(dir, { recursive: true });
  const out = resolve(dir, 'rv-robot-rig.bundle.mjs');
  await writeFile(out, built.outputFiles[0].text);
  return import(`${pathToFileURL(out).href}?t=${Date.now()}`);
}

/** The slice of `RVDrive` the derivation reads, over an authored node. */
export function driveView(node) {
  const d = node.userData.realvirtual.Drive;
  return {
    node,
    Direction: d.Direction,
    ReverseDirection: !!d.ReverseDirection,
    UseLimits: !!d.UseLimits,
    LowerLimit: d.LowerLimit,
    UpperLimit: d.UpperLimit,
    // The file is authored AT the home pose, so home == authored local TRS,
    // which is exactly what `RVDrive.initDrive` captures as its base.
    getHomeLocalPosition: (out = new Vector3()) => out.copy(node.position),
    getHomeLocalQuaternion: (out = new Quaternion()) => out.copy(node.quaternion),
    computePoseTransform(position, outPosition, outQuaternion) {
      // This script reads the zero-offset CRX authoring fixture. Posed drives
      // require the real RVDrive conversion, never a second direction table.
      if (position !== 0 || (d.Offset ?? 0) !== 0) {
        throw new Error('Authored drive view requires zero position and Offset; use RVDrive for posed chains.');
      }
      outPosition.copy(node.position);
      outQuaternion.copy(node.quaternion);
      return true;
    },
  };
}

/** Derive the `RobotIK` block exactly as `ik.robot.rig` would write it. */
export async function deriveRig(file = resolve(ROOT, FILE)) {
  const rig = await importRobotRig();
  const tree = await loadGlbAsThree(file);
  const root = tree.byPath.get(R);
  if (!root) throw new Error(`${FILE}: no root "${R}"`);
  const pathOf = new Map([...tree.byPath].map(([p, n]) => [n, p]));
  const drives = [];
  root.traverse((n) => { if (n.userData?.realvirtual?.Drive) drives.push(driveView(n)); });

  const derivation = rig.deriveSerialAxisChain(root, drives);
  if (derivation.failure) throw new Error(`rig derivation failed: ${derivation.failure}`);
  const chain = rig.chainFromDerivation(root, derivation);
  if (!chain) throw new Error('rig derivation: no joint chain');
  const wrist = rig.measureWristType(rig.chainGeometry(chain));
  const estimate = rig.estimateOpwFromChain(chain);
  const registry = { getPathForNode: (n) => pathOf.get(n) ?? null };
  const fields = rig.buildRobotIkRigFields(registry, derivation, estimate, wrist);
  if ('error' in fields) throw new Error(`rig fields: ${fields.error}`);
  return { fields, wrist, estimate, chain, tcpReason: derivation.tcpReason };
}

// ─── The TCP at the grip point ───────────────────────────────────────────────

const TCP_PATH = `${R}/A1/A2/A3/A4/A5/A6/TCP`;
const FINGERS = ['SchunkEGH80Gripper/LeftFinger', 'SchunkEGH80Gripper/RightFinger'];
/** A face plane counts as a jaw pad from this area on, mm² (drops slivers). */
const PAD_MIN_AREA_MM2 = 50;

/** Triangles of every mesh below `node` in the frame `toFrame`, as [a, b, c]. */
function trianglesOf(node, toFrame) {
  const out = [];
  node.traverse((m) => {
    if (!m.isMesh) return;
    const g = m.geometry; const p = g.attributes.position; const idx = g.index;
    const n = idx ? idx.count : p.count;
    const mat = new Matrix4().multiplyMatrices(toFrame, m.matrixWorld);
    for (let i = 0; i < n; i += 3) {
      out.push([0, 1, 2].map((k) => new Vector3().fromBufferAttribute(p, idx ? idx.getX(i + k) : i + k).applyMatrix4(mat)));
    }
  });
  return out;
}

/**
 * The grip point of the built-in gripper in the CURRENT `TCP` frame, metres,
 * measured from the finger meshes (no number typed by hand):
 *
 *  1. jaw axis = from the right to the left finger's vertex centroid;
 *  2. per finger, the faces whose normal points at the other finger (within 8°)
 *     on the DISTAL half of the finger (along the TCP's +Z, the tool axis; this
 *     leaves out the finger root that slides inside the gripper body), grouped
 *     by plane (0.1 mm); the innermost plane with at least
 *     {@link PAD_MIN_AREA_MM2} is the pad;
 *  3. grip point = the mean of the two pad faces' bounding-box centres: centre
 *     between the pads, half way along the pad length and width.
 *
 * Rounded to 0.1 mm. Returns the pads too, for the log.
 */
export function measureJawCentre(tree) {
  const tcp = tree.byPath.get(TCP_PATH);
  if (!tcp) throw new Error(`${FILE}: no node at "${TCP_PATH}"`);
  tree.root.updateMatrixWorld(true);
  const toTcp = new Matrix4().copy(tcp.matrixWorld).invert();
  const tris = FINGERS.map((f) => {
    const node = tree.byPath.get(`${TCP_PATH}/${f}`);
    if (!node) throw new Error(`${FILE}: no finger at "${TCP_PATH}/${f}"`);
    return trianglesOf(node, toTcp);
  });
  const centroid = (ts) => ts.reduce((s, t) => s.add(t[0]).add(t[1]).add(t[2]), new Vector3()).divideScalar(ts.length * 3);
  const [cL, cR] = tris.map(centroid);
  const axis = new Vector3().subVectors(cL, cR).normalize();
  const pads = tris.map((ts, i) => {
    const toOther = i === 0 ? axis.clone().negate() : axis.clone();
    let zMin = Infinity; let zMax = -Infinity;
    for (const t of ts) for (const v of t) { zMin = Math.min(zMin, v.z); zMax = Math.max(zMax, v.z); }
    const zMid = (zMin + zMax) / 2;
    const planes = new Map();
    for (const [a, b, c] of ts) {
      const nrm = new Vector3().subVectors(b, a).cross(new Vector3().subVectors(c, a));
      const area = nrm.length() / 2;
      if (area <= 0 || nrm.normalize().dot(toOther) < Math.cos((8 * Math.PI) / 180)) continue;
      if ((a.z + b.z + c.z) / 3 < zMid) continue;
      const key = Math.round(a.dot(toOther) * 1e4); // 0.1 mm planes; larger = further inwards
      const pl = planes.get(key) ?? { key, area: 0, min: new Vector3(Infinity, Infinity, Infinity), max: new Vector3(-Infinity, -Infinity, -Infinity) };
      pl.area += area * 1e6;
      for (const v of [a, b, c]) { pl.min.min(v); pl.max.max(v); }
      planes.set(key, pl);
    }
    const pad = [...planes.values()].filter((p) => p.area >= PAD_MIN_AREA_MM2).sort((p, q) => q.key - p.key)[0];
    if (!pad) throw new Error(`${FINGERS[i]}: no jaw pad face found`);
    return { finger: FINGERS[i], areaMm2: pad.area, min: pad.min, max: pad.max, centre: pad.min.clone().add(pad.max).multiplyScalar(0.5) };
  });
  const r4 = (x) => Math.round(x * 1e4) / 1e4 + 0; // 0.1 mm, no -0
  const centre = pads[0].centre.clone().add(pads[1].centre).multiplyScalar(0.5);
  return { offset: [r4(centre.x), r4(centre.y), r4(centre.z)], jawGapMm: pads[0].centre.distanceTo(pads[1].centre) * 1000, pads };
}

/**
 * Move the `TCP` node by `offset` (TCP-local, m) and its children back by the
 * same, so nothing moves in the world; existing `Robotpath` targets follow the
 * TCP (`target · T(offset)`), their `AxisPos` unchanged. Returns a log.
 */
export function seatTcp(json, offset) {
  const log = [];
  const d = new Vector3(...offset);
  if (d.length() < 1e-5) return log;
  const ti = findByPath(json, TCP_PATH);
  if (ti === null) throw new Error(`${FILE}: no node at "${TCP_PATH}"`);
  const tcp = json.nodes[ti];
  const q = new Quaternion(...(tcp.rotation ?? [0, 0, 0, 1]));
  const t = new Vector3(...(tcp.translation ?? [0, 0, 0])).add(d.clone().applyQuaternion(q));
  tcp.translation = [r6(t.x), r6(t.y), r6(t.z)];
  log.push(`${TCP_PATH}: seated at the jaw centre, moved ${JSON.stringify(offset)} m in its own frame`);
  for (const ci of tcp.children ?? []) {
    const c = json.nodes[ci];
    const ct = new Vector3(...(c.translation ?? [0, 0, 0])).sub(d);
    c.translation = [r6(ct.x), r6(ct.y), r6(ct.z)];
    log.push(`${TCP_PATH}/${c.name}: moved back by the same offset (world pose kept)`);
  }
  const pi = findByPath(json, `${R}/${PATH_NODE}`);
  for (const ci of pi === null ? [] : json.nodes[pi].children ?? []) {
    const n = json.nodes[ci];
    if (!n.extras?.realvirtual?.IKTarget) continue;
    const nq = new Quaternion(...(n.rotation ?? [0, 0, 0, 1]));
    const p = new Vector3(...(n.translation ?? [0, 0, 0])).add(d.clone().applyQuaternion(nq));
    n.translation = [r6(p.x), r6(p.y), r6(p.z)];
    log.push(`${R}/${PATH_NODE}/${n.name}: follows the TCP (AxisPos unchanged)`);
  }
  const info = json.scenes?.[0]?.extras?.realvirtual?.DocumentInfo;
  const said = 'the *TCP* node marks the tool centre point';
  if (info && typeof info.description === 'string' && info.description.includes(said) && !info.description.includes(`${said} between`)) {
    info.description = info.description.replace(said, `${said} between the gripper jaw pads`);
    info.updatedAt = new Date().toISOString();
    log.push('DocumentInfo: the TCP sentence names the jaw pads');
  }
  return log;
}

// ─── The demo path ───────────────────────────────────────────────────────────

/** Solve the demo targets; returns per target the AxisPos and the TCP pose. */
export async function solveDemoPath() {
  const chain = await readChain();
  const tcp = chain.tree.byPath.get(`${R}/A1/A2/A3/A4/A5/A6/TCP`);
  const chainTcp = { ...chain, a6ToGripper: new Matrix4().compose(tcp.position, tcp.quaternion, new Vector3(1, 1, 1)) };
  const quat = toolQuat(TOOL_YAW_DEG);
  let from = null;
  const out = [];
  for (const t of DEMO_TARGETS) {
    const r = solveRobust(chain, new Vector3(...t.pos), quat, t.name, from);
    from = r.q;
    const m = fk(chainTcp, r.q);
    const p = new Vector3(); const q = new Quaternion(); const s = new Vector3();
    m.decompose(p, q, s);
    out.push({ ...t, axisPos: r.q, posErrMm: r.posErrMm, rotErrDeg: r.rotErrDeg, tcpPos: p, tcpQuat: q });
  }
  return out;
}

const r6 = (x) => +x.toFixed(6);

function ikTargetExtras(t) {
  return {
    _fullTypeName: 'realvirtual.IKTarget',
    _version: 2,
    _enabled: true,
    FollowInEditMode: true,
    SpeedToTarget: t.speed,
    LinearAcceleration: 200,
    InterpolationToTarget: t.interpolation,
    LinearSpeedToTarget: 200,
    TurnCorrection: false,
    SetSignalDuration: 0.5,
    WaitForSeconds: t.wait,
    PickAndPlace: false,
    Pick: false,
    Place: false,
    EnableBlending: false,
    BlendRadius: 25,
    AxisPos: t.axisPos,
  };
}

/** Apply rig + path + Erratic removal to the JSON chunk. Returns a log. */
export function applyRobotIk(json, rig, targets, { rigOnly = false } = {}) {
  const log = [];
  const at = (path) => {
    const i = findByPath(json, path);
    if (i === null) throw new Error(`${FILE}: no node at "${path}"`);
    return i;
  };
  const rvOf = (idx) => {
    const n = json.nodes[idx];
    n.extras ??= {};
    n.extras.realvirtual ??= {};
    return n.extras.realvirtual;
  };

  // Match the web save form: TCP is a bare address record; axes retain their
  // component metadata. Seed with the loader's shared algorithm, keeping IDs.
  const seeded = seedNodeIdsForFile(json);
  if (seeded.duplicates.length) throw new Error(`${FILE}: duplicate authored NodeIds`);
  const referenced = new Map();
  const addressOf = (path) => {
    const index = at(path);
    const id = seeded.ids[index];
    if (!id) throw new Error(`${FILE}: no reachable NodeId at "${path}"`);
    referenced.set(index, id);
    return `#${id}`;
  };
  const fields = { ...rig.fields };
  if (typeof fields.TCP === 'string' && fields.TCP) fields.TCP = { address: addressOf(fields.TCP) };
  if (Array.isArray(fields.Axis)) fields.Axis = fields.Axis.map((ref) => {
    if (typeof ref.path !== 'string') return ref;
    const { path, ...metadata } = ref;
    return { ...metadata, address: addressOf(path) };
  });
  for (const [index, id] of referenced) rvOf(index).NodeId = id;

  if (!rigOnly) {
    let path = R;
    for (const a of AXES) {
      path += `/${a}`;
      const rv = rvOf(at(path));
      if (rv.Drive_ErraticPosition) { delete rv.Drive_ErraticPosition; log.push(`${path}: Drive_ErraticPosition removed`); }
    }
  }

  const rootRv = rvOf(at(R));
  rootRv.RobotIK = { _fullTypeName: 'realvirtual.RobotIK', _version: 2, _enabled: true, ...fields };
  log.push(`${R}: RobotIK ${rig.fields.WristType}, TCP ${JSON.stringify(fields.TCP ?? '(flange)')}`);
  if (rigOnly) return log;

  const group = createGroup(json, R, PATH_NODE);
  const pathIdx = group.nodeIndex;
  const refs = [];
  for (const t of targets) {
    const { nodeIndex } = createGroup(json, `${R}/${PATH_NODE}`, t.name);
    const n = json.nodes[nodeIndex];
    n.translation = [r6(t.tcpPos.x), r6(t.tcpPos.y), r6(t.tcpPos.z)];
    n.rotation = [r6(t.tcpQuat.x), r6(t.tcpQuat.y), r6(t.tcpQuat.z), r6(t.tcpQuat.w)];
    rvOf(nodeIndex).IKTarget = ikTargetExtras(t);
    refs.push({ type: 'ComponentReference', path: `${R}/${PATH_NODE}/${t.name}`, componentType: 'realvirtual.IKTarget', componentIndex: 0 });
    log.push(`${R}/${PATH_NODE}/${t.name}: AxisPos ${JSON.stringify(t.axisPos)}`);
  }
  rvOf(pathIdx).IKPath = {
    _fullTypeName: 'realvirtual.IKPath',
    _version: 2,
    _enabled: true,
    SpeedOverride: 1,
    SetNewTCP: false,
    DrawPath: true,
    DrawTargets: true,
    DebugPath: false,
    DebugBlending: false,
    StartPath: false,
    LoopPath: true,
    Path: refs,
  };
  log.push(`${R}/${PATH_NODE}: IKPath, ${refs.length} targets, StartPath false, LoopPath true`);

  // The document description named the erratic demo motion — say what it has now.
  const info = json.scenes?.[0]?.extras?.realvirtual?.DocumentInfo;
  if (info && typeof info.description === 'string') {
    info.description = info.description.replace(
      /Some drives carry `Drive_ErraticPosition` for a demo motion and the gripper/,
      'A `RobotIK` rig and a demo `IKPath` *Robotpath* (Home, Pick, Place — switch it on with `StartPath`) make it a ready inverse-kinematics robot, and the gripper',
    );
    info.updatedAt = new Date().toISOString();
  }
  return log;
}

async function main() {
  const args = process.argv.slice(2);
  const rigOnly = args.includes('--rig-only');
  const file = resolve(ROOT, FILE);
  console.log(`[author-robot-ik] ${FILE}`);
  // The TCP first: the rig (ToolOffset) and the demo path are derived from it.
  const jaw = measureJawCentre(await loadGlbAsThree(file));
  for (const p of jaw.pads) {
    console.log(`  jaw pad  ${p.finger}: ${p.areaMm2.toFixed(0)} mm², TCP-frame mm min ${p.min.toArray().map((x) => (x * 1000).toFixed(1))} max ${p.max.toArray().map((x) => (x * 1000).toFixed(1))}`);
  }
  console.log(`  grip point in the current TCP frame ${JSON.stringify(jaw.offset)} m (pad gap ${jaw.jawGapMm.toFixed(1)} mm)`);
  if (!args.includes('--check')) {
    const glb = readGlb(await readFile(file));
    // The joint limits go with the seating step: both run in every mode (also --rig-only), both are idempotent.
    const seatLog = [...seatTcp(glb.json, jaw.offset), ...applyJointLimits(glb.json)];
    if (seatLog.length) {
      await writeFile(file, writeGlb(glb.json, glb.rest));
      for (const line of seatLog) console.log(`  ~ ${line}`);
    } else console.log('  TCP already at the jaw centre');
  }
  const rig = await deriveRig(file);
  const preview = readGlb(await readFile(file)).json;
  applyRobotIk(preview, rig, [], { rigOnly: true });
  const writtenTcp = preview.nodes[findByPath(preview, R)].extras.realvirtual.RobotIK.TCP;
  console.log(`  RobotIK  WristType ${rig.fields.WristType} (${rig.wrist.evidence})`);
  console.log(`           confidence ${rig.estimate.confidence}, TCP ${JSON.stringify(writtenTcp)} (${rig.tcpReason})`);
  console.log(`           a1 ${rig.fields.a1} a2 ${rig.fields.a2} b ${rig.fields.b} c1 ${rig.fields.c1} c2 ${rig.fields.c2} c3 ${rig.fields.c3} c4 ${rig.fields.c4}`);
  console.log(`           ToolOffset ${JSON.stringify(rig.fields.ToolOffset)}, convention ${rig.fields.ToolOffsetConvention}`);
  const targets = rigOnly ? [] : await solveDemoPath();
  for (const t of targets) {
    console.log(`  ${t.name.padEnd(12)} q ${JSON.stringify(t.axisPos)}  err ${t.posErrMm.toFixed(4)} mm / ${t.rotErrDeg.toFixed(4)} deg`);
  }
  if (args.includes('--check')) { console.log('  --check: nothing written'); return; }

  const { json, rest } = readGlb(await readFile(file));
  const log = applyRobotIk(json, rig, targets, { rigOnly });
  await writeFile(file, writeGlb(json, rest));
  for (const line of log) console.log(`  ~ ${line}`);
  console.log(`  wrote ${FILE}`);
  if (!rigOnly && !args.includes('--no-catalog')) {
    execFileSync(process.execPath, [resolve(HERE, 'build-local-library-catalog.mjs')], { stdio: 'inherit' });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
