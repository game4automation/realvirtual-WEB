// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** UR10e flange and tool conversion against an independent DH reference.
 * Authoring GLB + real RVDrive transforms; no runtime bake, IK solver or export
 * conversion is used as the reference. Run only through the wrapper session.
 *
 * Sources:
 * https://www.universal-robots.com/articles/ur/application-installation/dh-parameters-for-calculations-of-kinematics-and-dynamics/
 * https://raw.githubusercontent.com/UniversalRobots/Universal_Robots_ROS2_Description/3.5.1/urdf/ur_macro.xacro
 * ../realvirtual-WebViewer-Private~/projects/UR10e-Workcell/robot/SOURCE.md
 *
 * C = Rx(-pi/2) maps ROS (x,y,z) to glTF (x,z,-y).
 * B = Rz(pi) is ROS base_link -> controller base, from ur_macro.xacro.
 * The rig preserves the controller tool0 axes in its named tool0 node:
 *     G_tool0(q) = C B H_DH(q), not C B H_DH(q) C^-1.
 * The distinction matters: changing every node's local basis is different
 * from placing a robot in a different base frame.
 *
 * No joint-zero offsets: DH rotations can be regrouped algebraically into
 * the following authoring chain (a,d positive lengths here):
 * Ty(d1) Ry(q1) Rz(-q2) Tx(|a2|) Rz(-q3)
 * T(|a3|,0,-d4) Rz(-q4) Ty(-d5) Ry(-q5)
 * Tz(-d6) Rz(-q6) Ry(pi) = C B H_DH(q).
 * Thus positive drive degrees are positive ROS/DH radians, with delta=0
 * for all six joints. The fixed B is a base transform, NOT a q1 offset.
 * This identity follows by conjugating the DH axes with C B and collecting
 * the constant Rx(alpha) factors; none of these constants is fitted to poses.
 *
 * E(G) = M G M (translation in mm), M=Rz(pi), so
 * E(G_tool0) = A H_DH M, A=M C B=Rx(pi/2).
 * Native controller pose is A^-1 E(G_tool0) M. Raw E(G) alone is not H_DH.
 * wrist_3 -> named tool0 is an additional authored local Ry(pi), 0 mm.
 */

import { describe, expect, it } from 'vitest';
import { NodeIO, type Node as GltfNode } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { fileURLToPath } from 'node:url';
import { Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { RVDrive } from '../src/core/engine/rv-drive';
import { existsSync } from 'node:fs';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { gltfPoseToExport } from '../src/core/robot-program/rv-robot-coord';
import { measureRobotToolPose } from '../src/core/robot-program/rv-robot-tool-pose';
import { robotFlangeNode } from '../src/core/engine/rv-robot-flange';

// Product regression: retain the spike's independent DH and E(T) reference and
// every numerical assertion below; additionally exercise the actual flange
// resolver and tool-pose exporter. Native UR output adapters remain Phase 2.

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];
type M4 = number[];

// Copied from spike-2408-coord.node.test.ts: independent row-major maths.
function quatToM4(q: Readonly<Quat>, t: Readonly<Vec3>): M4 {
  const [x, y, z, w] = q;
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), t[0],
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), t[1],
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), t[2],
    0, 0, 0, 1,
  ];
}

function mul(a: M4, b: M4): M4 {
  const r = new Array(16).fill(0);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[i * 4 + k] * b[k * 4 + j];
    r[i * 4 + j] = s;
  }
  return r;
}

const MH: M4 = [-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function scaleT(m: M4, s: number): M4 {
  const r = m.slice();
  r[3] *= s; r[7] *= s; r[11] *= s;
  return r;
}

function maxRotDiff(a: M4, b: M4): number {
  let d = 0;
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) d = Math.max(d, Math.abs(a[i] - b[i]));
  return d;
}

function posOf(m: M4): Vec3 { return [m[3], m[7], m[11]]; }

function referenceVendor(gltfBaseRel: M4): M4 {
  return scaleT(mul(mul(MH, gltfBaseRel), MH), 1000);
}

function threeToM4(m: Matrix4): M4 {
  const e = m.elements;
  return [e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14], e[3], e[7], e[11], e[15]];
}

// Additional independent rigid-transform and DH helpers.
const I = quatToM4([0, 0, 0, 1], [0, 0, 0]);
function inverseRigid(m: M4): M4 {
  const r = [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1];
  for (let i = 0; i < 3; i++) r[i * 4 + 3] = -r.slice(i * 4, i * 4 + 3).reduce((s, v, k) => s + v * m[k * 4 + 3], 0);
  return r;
}
function rx(angle: number): M4 {
  return quatToM4([Math.sin(angle / 2), 0, 0, Math.cos(angle / 2)], [0, 0, 0]);
}
const C = rx(-Math.PI / 2);
const B = MH;
const A = mul(mul(MH, C), B);
const WRIST_TO_TOOL = quatToM4([0, 1, 0, 0], [0, 0, 0]);

function standardDh(theta: number, a: number, d: number, alpha: number): M4 {
  const ct = Math.cos(theta), st = Math.sin(theta), ca = Math.cos(alpha), sa = Math.sin(alpha);
  return [ct, -st * ca, st * sa, a * ct, st, ct * ca, -ct * sa, a * st,
    0, sa, ca, d, 0, 0, 0, 1];
}
function dhTool0Mm(q: readonly number[]): M4 {
  const a = [0, -612.7, -571.55, 0, 0, 0];
  const d = [180.7, 0, 0, 174.15, 119.85, 116.55];
  const alpha = [Math.PI / 2, 0, 0, Math.PI / 2, -Math.PI / 2, 0];
  return q.reduce((t, theta, i) => mul(t, standardDh(theta, a[i], d[i], alpha[i])), I);
}
function residual(actual: M4, expected: M4) {
  const r = mul(inverseRigid(expected), actual);
  // atan2 is stable both near 0 and near pi (unlike acos(trace) near 0).
  const sine = Math.hypot(r[9] - r[6], r[2] - r[8], r[4] - r[1]) / 2;
  return {
    mm: Math.hypot(...posOf(actual).map((v, i) => v - posOf(expected)[i])),
    deg: Math.atan2(sine, (r[0] + r[5] + r[10] - 1) / 2) * 180 / Math.PI,
  };
}
function expectPose(actual: M4, expected: M4) {
  const error = residual(actual, expected);
  expect(error.mm).toBeLessThan(1e-6);
  expect(error.deg).toBeLessThan(1e-6);
}

const fixture = fileURLToPath(new URL('../../realvirtual-WebViewer-Private~/projects/UR10e-Workcell/UR10e-ChocolatePacking.glb', import.meta.url));
const JOINT_NAMES = ['shoulder_pan', 'shoulder_lift', 'elbow', 'wrist_1', 'wrist_2', 'wrist_3'];

/** The authoring route used by ik-drive-offset; no mesh rendering is needed. */
async function authoringRig() {
  const doc = await new NodeIO().registerExtensions(ALL_EXTENSIONS).read(fixture);
  const sources = doc.getRoot().listNodes().filter(n => n.getName() === 'Robot' && n.getExtras().realvirtual);
  expect(sources).toHaveLength(1);
  const root = new Object3D(), byAddress = new Map<string, Object3D>();
  function read(n: GltfNode, parent: Object3D): Object3D {
    const node = new Object3D(); node.name = n.getName();
    node.position.fromArray(n.getTranslation()); node.quaternion.fromArray(n.getRotation()).normalize();
    node.scale.fromArray(n.getScale()); node.userData = structuredClone(n.getExtras());
    expect(node.scale.toArray()).toEqual([1, 1, 1]);
    parent.add(node);
    const id = node.userData.realvirtual?.NodeId;
    if (id) {
      expect(byAddress.has(`#${id}`)).toBe(false);
      byAddress.set(`#${id}`, node);
    }
    n.listChildren().forEach(child => read(child, node));
    return node;
  }
  const base = read(sources[0], root);
  // Resolve the authored axis addresses, never a suffix/name guess.
  const references = base.userData.realvirtual.RobotIK.Axis as { address: string; componentType: string }[];
  expect(references).toHaveLength(6);
  const drives = references.map((ref, i) => {
    expect(ref.componentType).toBe('Drive');
    const node = byAddress.get(ref.address)!;
    expect(node?.name).toBe(JOINT_NAMES[i]);
    const raw = node.userData.realvirtual.Drive;
    expect(raw.Offset).toBe(0);
    const drive = Object.assign(new RVDrive(node), raw);
    drive.initDrive();
    return drive;
  });
  const wrist = drives[5].node;
  const tools = wrist.children.filter((n: Object3D) => n.name === 'tool0');
  expect(tools).toHaveLength(1);
  const tool = tools[0];
  root.updateWorldMatrix(true, true);
  expectPose(threeToM4(tool.matrix), WRIST_TO_TOOL);
  const registry = new NodeRegistry();
  registry.registerDocument(root);
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  drives.forEach(drive => registry.register('Drive', NodeRegistry.computeNodePath(drive.node), drive));
  const robot = new RVRobotIK(base);
  robot.init({ registry, root, authoring: true, expectSceneReady: true } as ComponentContext);
  return {
    drives, wrist, tool, robot,
    apply(q: readonly number[]) {
      drives.forEach((drive, i) => { drive.currentPosition = q[i] * 180 / Math.PI; drive.applyToNode(); });
      root.updateWorldMatrix(true, true);
    },
    pose(node: Object3D) {
      return new Matrix4().copy(base.matrixWorld).invert().multiply(node.matrixWorld);
    },
  };
}

const configurations = [
  { name: 'zero', q: [0, 0, 0, 0, 0, 0], rawMm: 420.021933951, rawDeg: [90, 180] },
  { name: 'mixed', q: [0.3, -1.2, 1.0, -0.5, 0.7, 0.4], rawMm: 1377.446912631, rawDeg: [97.790532691, 160.072720764] },
  { name: 'wrist_2=pi/2', q: [-0.4, -0.8, 0.6, 0.2, Math.PI / 2, -0.9], rawMm: 948.105679861, rawDeg: [160.288674729, 98.722364134] },
];

it('maps a tilted flange and a translated TCP into the same export basis', () => {
  const flange = gltfPoseToExport([.4, -.1, .2], [.5, .5, -.5, .5]);
  const tool = gltfPoseToExport([.01, .02, .15], [0, Math.SQRT1_2, 0, Math.SQRT1_2]);
  const expected = referenceVendor(mul(quatToM4([.5, .5, -.5, .5], [.4, -.1, .2]),
    quatToM4([0, Math.SQRT1_2, 0, Math.SQRT1_2], [.01, .02, .15])));
  expectPose(mul(quatToM4(flange.RotationQuat, flange.PositionMm), quatToM4(tool.RotationQuat, tool.PositionMm)), expected);
});

describe.skipIf(!existsSync(fixture))('plan-2408: UR10e authoring flange versus nominal vendor tool0', () => {
  it.each(configurations)('$name: real drives versus independent standard DH', async config => {
    const rig = await authoringRig(); rig.apply(config.q);
    expect(robotFlangeNode(rig.robot)).toBe(rig.tool);
    expect(robotFlangeNode(rig.robot)).not.toBe(rig.wrist);
    const actualTool = measureRobotToolPose(rig.robot);
    expect(actualTool.warnings).toEqual([]);
    expect(actualTool.pose).toBeDefined();
    const tcp = rig.robot.getTcpNode()!;
    const flangeToTcp = new Matrix4().copy(rig.tool.matrixWorld).invert().multiply(tcp.matrixWorld);
    expectPose(quatToM4(actualTool.pose!.RotationQuat, actualTool.pose!.PositionMm), referenceVendor(threeToM4(flangeToTcp)));
    const dh = dhTool0Mm(config.q);
    // DH tool0 expressed in the same E-coordinate bases as the measured pose.
    const dhInE = mul(mul(A, dh), MH);
    expect(maxRotDiff(A, rx(Math.PI / 2))).toBeLessThan(1e-12);
    const gltfTool = scaleT(mul(mul(C, B), dh), 0.001);
    const rows = [rig.wrist, rig.tool].map((node, index) => {
      const threePose = rig.pose(node), gltf = threeToM4(threePose);
      const mapped = referenceVendor(gltf);
      const p = new Vector3(), q = new Quaternion(), s = new Vector3();
      threePose.decompose(p, q, s); q.normalize();
      const exported = gltfPoseToExport(p.toArray(), q.toArray());
      expectPose(quatToM4(exported.RotationQuat, exported.PositionMm), mapped);
      const raw = residual(mapped, dh);
      const accounted = residual(mapped, dhInE);
      const native = mul(mul(inverseRigid(A), mapped), MH);
      expect(raw.mm).toBeCloseTo(config.rawMm, 6);
      expect(raw.deg).toBeCloseTo(config.rawDeg[index], 6);
      expect(accounted.mm).toBeLessThan(1e-6);
      if (node === rig.tool) {
        expectPose(gltf, gltfTool);
        expectPose(mapped, dhInE);
        expectPose(native, dh);
      } else {
        expect(accounted.deg).toBeCloseTo(180, 6);
        expectPose(mul(gltf, WRIST_TO_TOOL), gltfTool);
        expectPose(mul(mapped, referenceVendor(WRIST_TO_TOOL)), dhInE);
      }
      return { node: node.name, gltfM: gltf, mappedMm: mapped, dhMm: dh, raw, accounted, nativeResidual: residual(native, dh) };
    });
    console.log(`[spike-2408 Q1] ${config.name} q(rad)=${JSON.stringify(config.q)} ${JSON.stringify(rows)}`);
    rig.robot.dispose();
  });
});
