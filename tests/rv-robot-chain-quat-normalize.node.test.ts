// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Phase-1 regression guard, retaining the Phase-0 non-rigid input diagnosis. A unit quaternion
 * is necessary for a solver chain, but is NOT evidence that its source frame
 * was rigid. In particular, normalizing decompose()'s quaternion cannot repair
 * shear. The rejection assertions below must survive any later normalization fix.
 * These inputs now refuse the build with a named source node and reason; the
 * existing rigid controls and shipped chains also retain every output bit when
 * compared with the original derivation without the placement-frame check.
 * Orthogonal mirrored frames also retain the original chain bit-for-bit; only
 * sheared and degenerate relative frames are refused by the robot-chain guard.
 *
 * Component-model rules 5/6/7/8/10: glTF transforms, physical mm, the shared drive
 * direction table and robot-local frames. No fixture, source asset or product
 * file is rewritten. The authoring GLB inventory uses the same reader as the
 * existing library tests; the placement inventory uses the real bake helper.
 */
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, Quaternion, Vector3, type Mesh } from 'three';
import { loadGlbAsThree } from '../scripts/lib/rv-glb-three.mjs';
import { applySchema } from '../src/core/engine/rv-component-registry';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { directionToGltfAxis } from '../src/core/engine/rv-coordinate-utils';
import { chainFromAxisDrives, robotChainFrameFailure, type RobotChainFrameRefusal } from '../src/core/engine/rv-robot-chain';
import * as robotChain from '../src/core/engine/rv-robot-chain';
import * as rigidFrame from '../src/core/engine/rv-rigid-frame';
import { chainFromDerivation, deriveSerialAxisChain } from '../src/core/engine/rv-robot-rig';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import type { RVViewer } from '../src/core/rv-viewer';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import type { JointChainParams } from '../src/core/engine/rv-ik-solver';
import { registerRobotToolChangePort } from '../src/core/engine/rv-robot-tool-change-port';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { robotDerivedTcpFixture } from './helpers/robot-derived-tcp-fixture';
import { productGoldenRig } from './helpers/robot-program-product-golden';
import { robotPlacementFixture, robotTree } from './helpers/robot-placement-fixture';

afterEach(() => vi.unstubAllGlobals());

function deviations(chain: JointChainParams) {
  const axes = Array.from({ length: chain.axisHomeRot.length / 4 }, (_, i) =>
    Math.abs(Math.hypot(...chain.axisHomeRot.slice(i * 4, i * 4 + 4)) - 1));
  const tcp = Math.abs(Math.hypot(...chain.tcpLocalRot) - 1);
  return { axes, tcp, max: Math.max(...axes, tcp) };
}

function record(label: string, chain: JointChainParams) {
  const measured = deviations(chain);
  console.info('[chain-quaternion]', JSON.stringify({ case: label, ...measured }));
  expect(measured.max, label).toBeLessThan(1e-12);
}

/** Keep signed zero and every mantissa bit, including typed solver buffers. */
function bits(value: unknown): unknown {
  if (typeof value === 'number') return Array.from(new Uint8Array(Float64Array.of(value).buffer));
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return Array.from(value as ArrayLike<unknown>, bits);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, bits(v)]));
  return value;
}

/** Compare against the pre-guard calculation, with only validation bypassed. */
function unchangedChain(...args: Parameters<typeof chainFromAxisDrives>) {
  const chain = chainFromAxisDrives(...args);
  expect(chain).not.toBeNull();
  if (args[4]) expect(args[4]).toEqual({});
  const check = vi.spyOn(rigidFrame, 'assertRigidPlacementFrame').mockReturnValue({ ok: true });
  try {
    expect(bits(chain)).toEqual(bits(chainFromAxisDrives(...args)));
    expect(check).toHaveBeenCalled();
  } finally { check.mockRestore(); }
  return chain;
}

/**
 * Independent pre-guard 6R authoring calculation for the shipped CRX golden bits.
 * This reference bypasses rigidity validation by construction, without a spy or
 * a call to chainFromAxisDrives. Its explicit scope is live authored transforms
 * and rotary drives; frozen/tool/SCARA paths retain the broader guards below.
 */
function crxChainWithoutRigidityCheck(root: Object3D, axes: readonly RVDrive[], tcp: Object3D, homeDrives: readonly RVDrive[]): JointChainParams {
  expect(axes).toHaveLength(6);
  const byNode = new Map([...homeDrives, ...axes].map(drive => [drive.node, drive]));
  const worlds = new Map<Object3D, Matrix4>();
  const hp = new Vector3(), hq = new Quaternion();
  const worldAtHome = (node: Object3D): Matrix4 => {
    const cached = worlds.get(node);
    if (cached) return cached;
    expect(node.matrixAutoUpdate, `CRX authored transform: ${node.name}`).toBe(true);
    const parentWorld = node.parent ? worldAtHome(node.parent) : new Matrix4();
    const drive = byNode.get(node);
    if (drive) drive.computePoseTransform(0, hp, hq);
    const local = drive ? new Matrix4().compose(hp, hq, node.scale)
      : new Matrix4().compose(node.position, node.quaternion, node.scale);
    const world = parentWorld.clone().multiply(local);
    worlds.set(node, world);
    return world;
  };
  const axisHomePos = new Float64Array(18), axisHomeRot = new Float64Array(24), axisDir = new Float64Array(18);
  const relative = new Matrix4(), position = new Vector3(), rotation = new Quaternion(), scale = new Vector3();
  for (const [i, drive] of axes.entries()) {
    relative.copy(worldAtHome(i === 0 ? root : axes[i - 1].node)).invert().multiply(worldAtHome(drive.node));
    relative.decompose(position, rotation, scale);
    axisHomePos.set(position.toArray(), i * 3);
    axisHomeRot.set(rotation.toArray(), i * 4);
    const direction = directionToGltfAxis(drive.Direction);
    if (drive.ReverseDirection) direction.negate();
    axisDir.set(direction.toArray(), i * 3);
  }
  relative.copy(worldAtHome(axes[5].node)).invert().multiply(worldAtHome(tcp));
  relative.decompose(position, rotation, scale);
  const chain: JointChainParams = {
    axisHomePos, axisHomeRot, axisDir,
    tcpLocalOffset: [position.x, position.y, position.z],
    tcpLocalRot: [rotation.x, rotation.y, rotation.z, rotation.w],
  };
  if (axes.some(drive => drive.UseLimits)) {
    chain.jointLimits = {
      lower: Float64Array.from(axes, drive => drive.UseLimits ? drive.LowerLimit : -360),
      upper: Float64Array.from(axes, drive => drive.UseLimits ? drive.UpperLimit : 360),
    };
  }
  return chain;
}

/** Independent matrix witness: columns must be orthonormal and right-handed. */
function frameWitness(matrix: Matrix4) {
  const columns = [0, 1, 2].map(i => new Vector3().setFromMatrixColumn(matrix, i));
  const lengths = columns.map(v => v.length());
  const dots = [columns[0].dot(columns[1]), columns[0].dot(columns[2]), columns[1].dot(columns[2])];
  const rigidError = Math.max(...lengths.map(n => Math.abs(n - 1)), ...dots.map(Math.abs), Math.abs(matrix.determinant() - 1));
  const position = new Vector3(), quaternion = new Quaternion(), scale = new Vector3();
  matrix.decompose(position, quaternion, scale);
  const normalized = new Matrix4().compose(position, quaternion.clone().normalize(), scale);
  const normalizedResidual = Math.max(...matrix.elements.map((n, i) => Math.abs(n - normalized.elements[i])));
  return { lengths, dots, rigidError, quaternionDeviation: Math.abs(quaternion.length() - 1), normalizedResidual };
}

/** Six rotary drives are the smallest supported six-axis input; one mount is the defect. */
function minimal(site: 'axis' | 'tcp', scale: number, frozen = false) {
  const root = new Object3D(); root.name = 'Robot';
  const mount = new Object3D(); mount.name = 'NonRigidMount'; mount.scale.set(scale, 1, 1);
  let parent = root;
  if (site === 'axis') { root.add(mount); parent = mount; }
  const axes = Array.from({ length: 6 }, (_, i) => {
    const node = new Object3D(); node.name = `A${i + 1}`;
    if (site === 'axis' && i === 0) node.rotation.z = Math.PI / 4;
    parent.add(node); parent = node;
    const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationZ; drive.initDrive();
    return drive;
  });
  if (site === 'tcp') { parent.add(mount); parent = mount; }
  const tcp = new Object3D(); tcp.name = 'TCP'; tcp.position.set(.1, .02, .15);
  if (site === 'tcp') tcp.rotation.z = Math.PI / 4;
  parent.add(tcp); root.updateWorldMatrix(true, true);
  const previous = site === 'axis' ? root : axes[5].node;
  const target = site === 'axis' ? axes[0].node : tcp;
  const relative = previous.matrixWorld.clone().invert().multiply(target.matrixWorld);
  if (frozen) root.traverse(node => { node.matrixAutoUpdate = false; node.matrixWorldAutoUpdate = false; });
  return { root, mount, axes, tcp, relative };
}

function expectScenePose(root: Object3D, tcp: Object3D, chain: JointChainParams, commands: number[]) {
  const pose = chainFk(chain, commands).tcp;
  const fkWorld = new Matrix4().compose(new Vector3(...pose.pos), new Quaternion(...pose.quat), new Vector3(1, 1, 1))
    .premultiply(root.matrixWorld);
  const fp = new Vector3(), fq = new Quaternion(), fs = new Vector3();
  const sp = new Vector3(), sq = new Quaternion(), ss = new Vector3();
  fkWorld.decompose(fp, fq, fs); tcp.matrixWorld.decompose(sp, sq, ss);
  expect(fp.distanceTo(sp) * 1000, 'FK / scene TCP position, physical mm').toBeLessThan(1e-6);
  expect(fq.angleTo(sq), 'FK / scene TCP orientation, radians').toBeLessThan(1e-6);
}

describe('non-rigid relative frames: named refusal regression guard', () => {
  for (const [scale, reason] of [[2, 'sheared'], [0, 'degenerate']] as const) {
    it(`names the ${reason} source through a harmless uniform 0.001 mount before A2`, () => {
      const f = minimal('tcp', 1);
      const mount = new Object3D(); mount.name = 'ShearMount'; mount.scale.set(scale, 1, 1);
      const mmMount = new Object3D(); mmMount.name = 'MmMount'; mmMount.scale.setScalar(.001);
      f.axes[0].node.add(mount); mount.add(mmMount); mmMount.add(f.axes[1].node);
      f.axes[1].node.rotation.z = Math.PI / 4;
      f.axes[1].initDrive();
      f.root.updateWorldMatrix(true, true);
      const refusal: Partial<RobotChainFrameRefusal> = {};
      expect(chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes, refusal)).toBeNull();
      expect(refusal.code).toBe('robot-chain-frame-not-rigid');
      // S(0,1,1) * S(.001) * Rz(45deg) is singular, but every column is
      // longer than 1e-6. Its first two columns are collinear, so the shared
      // check correctly reports shear; the local source remains degenerate.
      const relative = f.axes[0].node.matrixWorld.clone().invert().multiply(f.axes[1].node.matrixWorld);
      expect(rigidFrame.assertRigidPlacementFrame(mount.matrix)).toMatchObject({ ok: false,
        reason: scale === 0 ? 'degenerate' : 'non-uniform' });
      expect(rigidFrame.assertRigidPlacementFrame(relative)).toMatchObject({ ok: false, reason: 'sheared' });
      expect(refusal.reason).toBe('sheared');
      expect(refusal.node).toBe(mount);
      expect(refusal.node?.name).toBe('ShearMount');
    });
  }

  it('falls back to the target for sibling axes without blaming a shared scaled ancestor', () => {
    const f = minimal('axis', 1);
    const outside = new Object3D(); outside.name = 'OutsideSegment'; outside.scale.set(3, 1, 1);
    outside.add(f.root);
    // Axis 1's R * S is shear-free and accepted. Its inverse relative to the
    // sibling axis 2 is sheared, but axis 2's branch has no offending local.
    f.axes[0].node.scale.set(2, 1, 1);
    f.root.add(f.axes[1].node);
    outside.updateWorldMatrix(true, true);
    const refusal: Partial<RobotChainFrameRefusal> = {};
    expect(chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes, refusal)).toBeNull();
    expect(refusal.code).toBe('robot-chain-frame-not-rigid');
    expect(refusal.reason).toBe('sheared');
    expect(refusal.node).toBe(f.axes[1].node);
  });

  for (const site of ['axis', 'tcp'] as const) for (const rotated of [false, true]) {
    it(`${site}, rotated=${rotated}: refuses a degenerate source and clears a reused diagnostic after repair`, () => {
      const f = minimal(site, 0);
      if (!rotated) {
        if (site === 'axis') {
          f.axes[0].node.rotation.set(0, 0, 0);
          f.axes[0].initDrive();
        } else f.tcp.rotation.set(0, 0, 0);
        f.root.updateWorldMatrix(true, true);
      }
      const refusal: Partial<RobotChainFrameRefusal> = {};
      expect(chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes, refusal)).toBeNull();
      expect(refusal.code).toBe('robot-chain-frame-not-rigid');
      expect(refusal.node).toBe(f.mount);
      expect(refusal.reason).toBe(rotated ? 'sheared' : 'degenerate');
      f.mount.scale.setScalar(1);
      f.root.updateWorldMatrix(true, true);
      expect(chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes, refusal)).not.toBeNull();
      expect(refusal).toEqual({});
    });
  }

  for (const site of ['axis', 'tcp'] as const) for (const frozen of [false, true]) {
    it(`${site}, frozen=${frozen}: refuses S(2,1,1) * Rz(45deg), instead of accepting a normalized rotation`, () => {
      const f = minimal(site, 2, frozen), witness = frameWitness(f.relative);
      // These assertions describe the INPUT, not a required defective output.
      // The basis dot is -1.5 (normalized dot -0.6); determinant 2 excludes a
      // reflection. All input quaternions are unit and there is no mm/m boundary.
      expect(witness.rigidError).toBeGreaterThan(1);
      expect(witness.dots[0]).toBeCloseTo(-1.5, 12);
      expect(witness.quaternionDeviation).toBeGreaterThan(1e-9);
      expect(witness.normalizedResidual).toBeGreaterThan(.4);
      const refusal: Partial<RobotChainFrameRefusal> = {};
      const chain = chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes, refusal);
      console.info('[chain-quaternion non-rigid]', JSON.stringify({ site, frozen, ...witness, chain: chain && deviations(chain) }));
      // A returned chain must meet the unit invariant (red in Phase 0), but that is
      // only containment: the source matrix has no correct rigid TCP pose.
      // Refusal remains required even if somebody adds quat.normalize(). A
      // caller must surface the offending node/frame as a named build problem.
      if (chain) expect.soft(deviations(chain).max, 'an accepted chain must contain unit quaternions').toBeLessThan(1e-12);
      expect(chain, `${f.mount.name}: non-rigid ${site} frame must refuse the build`).toBeNull();
      expect(refusal.code).toBe('robot-chain-frame-not-rigid');
      expect(refusal.node?.name).toBe('NonRigidMount');
      expect(refusal.reason).toBe('sheared');
    });
  }

  it('also refuses shear supplied by toolTransformOf, with a frozen TCP descendant', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
    const f = minimal('tcp', 2, true);
    const physicalParent = f.axes[5].node;
    const local = f.mount.matrix.clone();
    // Separate storage from the physical flange: only the public runtime port
    // supplies the effective parent/local transform. No private implementation.
    f.mount.removeFromParent(); f.root.add(f.mount);
    f.mount.matrix.identity(); f.mount.matrixWorld.identity();
    f.tcp.matrixWorld.copy(f.tcp.matrix);
    expect(frameWitness(f.tcp.matrixWorld).rigidError).toBeLessThan(1e-12);
    const unregister = registerRobotToolChangePort({
      transformOf: node => node === f.mount ? { parent: physicalParent, local } : null,
      authoredPoseOf: () => null, change: () => null, refresh() {}, reset() {},
    });
    try {
      const witness = frameWitness(local.clone().multiply(f.tcp.matrix));
      expect(witness.quaternionDeviation).toBeGreaterThan(1e-9);
      const refusal: Partial<RobotChainFrameRefusal> = {};
      const chain = chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes, refusal);
      console.info('[chain-quaternion tool port]', JSON.stringify({ ...witness, chain: chain && deviations(chain) }));
      if (chain) expect.soft(deviations(chain).max).toBeLessThan(1e-12);
      expect(chain, 'NonRigidMount: the tool port must not admit a non-rigid frame').toBeNull();
      expect(refusal.code).toBe('robot-chain-frame-not-rigid');
      expect(refusal.node?.name).toBe('NonRigidMount');
      expect(refusal.reason).toBe('sheared');
    } finally { unregister(); }
  });
});

describe('rigid controls: rotation, placement and uniform mm/m scale', () => {
  for (const site of ['axis', 'tcp'] as const) for (const baseScale of [1, .001]) {
    it(`${site}, base scale ${baseScale}: unit quaternions and FK equal the scene TCP`, () => {
      const f = minimal(site, 1);
      f.root.position.set(.4, .7, -.3); f.root.rotation.set(.2, -.4, .3); f.root.scale.setScalar(baseScale);
      f.root.updateWorldMatrix(true, true);
      expect(frameWitness(f.relative).rigidError).toBeLessThan(1e-12);
      const chain = unchangedChain(f.root, f.axes, f.tcp)!;
      expect(chain).not.toBeNull(); record(`rigid ${site}, base scale ${baseScale}`, chain);
      for (const commands of [[0, 0, 0, 0, 0, 0], [32, -48, 61, -93, 54, 90]]) {
        f.axes.forEach((drive, i) => { drive.currentPosition = commands[i]; drive.applyToNode(); });
        f.root.updateWorldMatrix(true, true);
        expectScenePose(f.root, f.tcp, chain, commands);
      }
    });
  }
});

describe('shear-free scale retains the original chain', () => {
  for (const site of ['axis', 'tcp'] as const) it(`${site}: accepts a mirrored mount, retaining every output bit and clearing an old refusal`, () => {
    const f = minimal(site, 2);
    const refusal: Partial<RobotChainFrameRefusal> = {};
    expect(chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes, refusal)).toBeNull();
    expect(refusal.reason).toBe('sheared');
    expect(refusal.node).toBe(f.mount);
    f.mount.scale.set(-1, 1, 1);
    f.root.updateWorldMatrix(true, true);
    const chain = unchangedChain(f.root, f.axes, f.tcp, f.axes, refusal)!;
    expect(refusal).toEqual({});
    record(`mirrored ${site}`, chain);
  });

  it('accepts a mirrored source through a harmless uniform 0.001 mount before A2, retaining every output bit', () => {
    const f = minimal('tcp', 1);
    const mount = new Object3D(); mount.name = 'MirroredMount'; mount.scale.set(-1, 1, 1);
    const mmMount = new Object3D(); mmMount.name = 'MmMount'; mmMount.scale.setScalar(.001);
    f.axes[0].node.add(mount); mount.add(mmMount); mmMount.add(f.axes[1].node);
    f.axes[1].node.rotation.z = Math.PI / 4;
    f.axes[1].initDrive();
    f.root.updateWorldMatrix(true, true);
    const relative = f.axes[0].node.matrixWorld.clone().invert().multiply(f.axes[1].node.matrixWorld);
    expect(rigidFrame.assertRigidPlacementFrame(relative)).toMatchObject({ ok: false, reason: 'mirrored' });
    const refusal: Partial<RobotChainFrameRefusal> = {};
    const chain = unchangedChain(f.root, f.axes, f.tcp, f.axes, refusal)!;
    expect(refusal).toEqual({});
    record('mirrored source through uniform scale between axes', chain);
  });

  for (const site of ['axis', 'tcp'] as const) it(`${site}: accepts S(2,1,1) without mount-relative rotation`, () => {
    const f = minimal(site, 2);
    if (site === 'axis') {
      f.axes[0].node.rotation.set(0, 0, 0);
      f.axes[0].initDrive();
    } else {
      f.tcp.rotation.set(0, 0, 0);
    }
    f.root.updateWorldMatrix(true, true);
    const refusal: Partial<RobotChainFrameRefusal> = {};
    const chain = unchangedChain(f.root, f.axes, f.tcp, f.axes, refusal)!;
    expect(refusal).toEqual({});
    record(`shear-free scale ${site}`, chain);
  });

  it('accepts uniform 0.001 scale between axes, retaining every output bit', () => {
    const f = minimal('axis', 1);
    const mount = new Object3D(); mount.name = 'MillimetreMount'; mount.scale.setScalar(.001);
    f.axes[0].node.add(mount); mount.add(f.axes[1].node);
    f.root.updateWorldMatrix(true, true);
    const refusal: Partial<RobotChainFrameRefusal> = {};
    const chain = unchangedChain(f.root, f.axes, f.tcp, f.axes, refusal)!;
    expect(refusal).toEqual({});
    record('uniform scale between axes', chain);
  });
});

/** The minimal robot as an unrigged model: nodes and drives in a registry, no RobotIK. */
function registered(f: ReturnType<typeof minimal>) {
  // A scene parent gives the robot root a non-empty path, like the SCARA MCP fixture.
  const scene = new Object3D(); scene.add(f.root); scene.updateMatrixWorld(true);
  let id = 0;
  f.root.traverse(n => setNodeId(n, `chain-${id++}`));
  const registry = new NodeRegistry(); registry.registerDocument(f.root);
  f.root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  f.axes.forEach(d => registry.register('Drive', NodeRegistry.computeNodePath(d.node), d));
  return { registry, path: NodeRegistry.computeNodePath(f.root), tools: new McpRobotTools(() => ({ registry } as RVViewer)) };
}

describe('6R rig derivation names a non-rigid frame (plan-2566 phase 2, finding 4)', () => {
  for (const [site, scale, rotated, reason] of [
    ['axis', 2, true, 'sheared'], ['tcp', 2, true, 'sheared'], ['tcp', 0, false, 'degenerate'],
  ] as const) {
    it(`${site} mount S(${scale},1,1), rotated=${rotated}: derivation fails with the named ${reason} frame`, () => {
      const f = minimal(site, scale);
      if (!rotated) { f.tcp.rotation.set(0, 0, 0); f.root.updateWorldMatrix(true, true); }
      const d = deriveSerialAxisChain(f.root, f.axes);
      expect(d.axes).toEqual(f.axes); expect(d.tcp).toBe(f.tcp);
      expect(d.failure).toBe(robotChainFrameFailure(f.mount, reason));
      expect(d.failure).toBe(`Robot chain frame at "NonRigidMount" is not rigid: ${reason}.`);
      expect(chainFromDerivation(f.root, d)).toBeNull();
      // Repairing the mount restores the unchanged rigid derivation.
      f.mount.scale.setScalar(1); f.root.updateWorldMatrix(true, true);
      const repaired = deriveSerialAxisChain(f.root, f.axes);
      expect(repaired.failure).toBeNull();
      expect(chainFromDerivation(f.root, repaired)).not.toBeNull();
      expect(bits(chainFromDerivation(f.root, repaired))).toEqual(bits(chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes)));
    });
  }

  it('a diagnostic chain build that throws keeps the derivation as before (cycle through the tool port)', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
    const f = minimal('tcp', 1);
    // A real provider input: the tool port names the TCP as its own effective parent,
    // so the home-pose walk of chainFromAxisDrives throws on the physical cycle.
    const unregister = registerRobotToolChangePort({
      transformOf: node => node === f.tcp ? { parent: f.tcp, local: new Matrix4() } : null,
      authoredPoseOf: () => null, change: () => null, refresh() {}, reset() {},
    });
    try {
      expect(() => chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes, {})).toThrow('Physical hierarchy contains a cycle.');
      const d = deriveSerialAxisChain(f.root, f.axes);
      expect(d.failure).toBeNull();
      expect(d.axes).toEqual(f.axes); expect(d.tcp).toBe(f.tcp);
      expect(d.rotaryCandidates).toEqual(f.axes.map(drive => drive.node));
    } finally { unregister(); }
  });

  it('a diagnostic chain build that returns null without a refusal keeps the derivation as before', () => {
    // Unreachable for six rotary axes through real inputs today (only the throw
    // above is), so the chain builder itself is stubbed for this branch.
    const f = minimal('axis', 1);
    const build = vi.spyOn(robotChain, 'chainFromAxisDrives').mockReturnValue(null);
    try {
      const d = deriveSerialAxisChain(f.root, f.axes);
      expect(build).toHaveBeenCalled();
      expect(d.failure).toBeNull();
      expect(d.axes).toEqual(f.axes); expect(d.tcp).toBe(f.tcp);
      expect(d.rotaryCandidates).toEqual(f.axes.map(drive => drive.node));
    } finally { build.mockRestore(); }
  });

  it('the MCP rig and rig-diagnose reads return the named frame message', async () => {
    const f = minimal('axis', 2), { registry, path, tools } = registered(f);
    const expected = 'Robot chain frame at "NonRigidMount" is not rigid: sheared.';
    try {
      const rig = JSON.parse(await tools.rigRobot(path));
      expect(rig.ok).toBeUndefined();
      expect(rig.error).toBe(expected);
      expect(rig.path).toBe(path);
      const diagnose = JSON.parse(await tools.queryRigDiagnose(path));
      expect(diagnose.alreadyRigged).toBe(false);
      expect(diagnose.chainDerivable).toBe(false);
      expect(diagnose.derivation.failure).toBe(expected);
    } finally { registry.clear(); }
  });

  for (const site of ['axis', 'tcp'] as const) for (const baseScale of [1, .001]) {
    it(`rigid ${site}, base scale ${baseScale}: failure stays null and the chain keeps every bit`, () => {
      const f = minimal(site, 1);
      f.root.position.set(.4, .7, -.3); f.root.rotation.set(.2, -.4, .3); f.root.scale.setScalar(baseScale);
      f.root.updateWorldMatrix(true, true);
      const d = deriveSerialAxisChain(f.root, f.axes);
      expect(d.failure).toBeNull(); expect(d.axes).toEqual(f.axes); expect(d.tcp).toBe(f.tcp);
      const chain = chainFromDerivation(f.root, d);
      expect(chain).not.toBeNull();
      expect(bits(chain)).toEqual(bits(chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes)));
    });
  }

  it('a mirrored or shear-free scaled 6R mount still derives without failure', () => {
    const mountScales: [number, number, number][] = [[-1, 1, 1], [2, 1, 1]];
    for (const mountScale of mountScales) {
      const f = minimal('tcp', 1);
      f.mount.scale.set(...mountScale);
      if (mountScale[0] === 2) f.tcp.rotation.set(0, 0, 0);
      f.root.updateWorldMatrix(true, true);
      const d = deriveSerialAxisChain(f.root, f.axes);
      expect(d.failure, `mount scale ${mountScale}`).toBeNull();
      expect(chainFromDerivation(f.root, d)).not.toBeNull();
      expect(bits(chainFromDerivation(f.root, d))).toEqual(bits(chainFromAxisDrives(f.root, f.axes, f.tcp, f.axes)));
    }
  });
});

function initDrives(root: Object3D) {
  const drives: RVDrive[] = [];
  root.traverse(node => {
    const raw = node.userData.realvirtual?.Drive;
    if (!raw) return;
    const drive = new RVDrive(node);
    applySchema(drive as unknown as Record<string, unknown>, RVDrive.schema, raw);
    drive.initDrive(); drives.push(drive);
  });
  return drives;
}

/** Authoring meshes only. Baked/shared geometry is released by its owning helper. */
function disposeAuthoring(root: Object3D) {
  root.traverse(node => {
    const mesh = node as Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) material.dispose();
  });
}

type SourceRef = string | { address?: string; path?: string };
interface SourceRig { Axis: SourceRef[]; TCP: SourceRef }

/** Exact authored references only; never a suffix/name guess for a stored ref. */
function sourceNodes(root: Object3D, rig: SourceRig) {
  const paths = new Map<string, Object3D>(), ids = new Map<string, Object3D>();
  function visit(node: Object3D, prefix = '') {
    const path = prefix ? `${prefix}/${node.name}` : node.name;
    paths.set(path, node);
    const id = node.userData.realvirtual?.NodeId;
    if (typeof id === 'string') {
      if (ids.has(id)) throw Error(`Duplicate authored node id: ${id}`);
      ids.set(id, node);
    }
    node.children.forEach(child => visit(child, path));
  }
  visit(root);
  function read(ref: SourceRef) {
    const node = typeof ref === 'string' ? paths.get(ref)
      : ref.address?.startsWith('#') ? ids.get(ref.address.slice(1)) : ref.path ? paths.get(ref.path) : undefined;
    if (!node) throw Error(`Unresolved authored reference: ${JSON.stringify(ref)}`);
    return node;
  }
  return { axes: rig.Axis.map(read), tcp: read(rig.TCP) };
}

// Every shipped library robot, plus every GLB robot geometry used by the chain,
// offset, SCARA, Pieper, PLC pose/blend and tool/program tests. Optional private
// assets are explicit skipped cases in a Community checkout; no private import.
const library = resolve('public/library/Robots');
const assetCases = [
  ...readdirSync(library).filter(name => name.endsWith('.glb')).map(name => ({ file: resolve(library, name), optional: false })),
  { file: resolve('public/perf/Robots/FanucCRX-10iA-L-erratic.glb'), optional: false },
  ...[
    'projects/Development/models/DemoRobotIK.glb',
    'tests/fixtures/robots/Autonox-articc6-1199-3kg.glb',
    'tests/fixtures/robots/Autonox-articc6-1803-20kg.glb',
    'tests/fixtures/robots/Autonox-sCara4-600-1kg.glb',
    'projects/UR10e-Workcell/robot/UR10e.glb',
    'projects/UR10e-Workcell/UR10e-ChocolatePacking.glb',
  ].map(file => ({ file: resolve('../realvirtual-WebViewer-Private~', file), optional: true })),
];

describe('existing robot/fixture chains: max ||q|-1| < 1e-12', () => {
  for (const { file, optional } of assetCases) {
    it.skipIf(optional && !existsSync(file))(`${file}: authored transforms and nonzero drive offsets`, async () => {
      const tree = await loadGlbAsThree(file);
      try {
        const allDrives = initDrives(tree.root), byNode = new Map(allDrives.map(d => [d.node, d]));
        const roots = tree.nodes.filter(node => node.userData.realvirtual?.RobotIK);
        if (!roots.length) roots.push(tree.root);
        for (const root of roots) {
          const rig = root.userData.realvirtual?.RobotIK as SourceRig | undefined;
          const authored = rig ? sourceNodes(root, rig) : null;
          const derivation = authored ? null : deriveSerialAxisChain(root, allDrives);
          if (derivation) expect(derivation.failure, file).toBeNull();
          if (authored?.axes.length === 6) {
            // plan-2566 phase 2: the 6R rig derivation now builds the chain to name a
            // non-rigid frame; no shipped rigid robot may be refused for its frames.
            // Unconditional: the derivation succeeds with exactly the authored axes. Its
            // heuristic TCP may differ from the authored one (DemoRobotIK: TCPRobot vs
            // TCPToolOffset), so the chain is compared with the SAME derived axes + TCP.
            const derived = deriveSerialAxisChain(root, allDrives);
            expect(derived.failure, file).toBeNull();
            expect(derived.axes.map(drive => drive.node), file).toEqual(authored.axes);
            const derivedChain = chainFromDerivation(root, derived);
            expect(derivedChain, file).not.toBeNull();
            expect(bits(derivedChain), file).toEqual(bits(chainFromAxisDrives(root, derived.axes, derived.tcp, allDrives)));
          }
          const axes = authored ? authored.axes.map(node => {
            const drive = byNode.get(node); if (!drive) throw Error(`No drive on ${node.name}`); return drive;
          }) : derivation!.axes;
          // The unrigged UR fixture explicitly uses tool0 in the PLC tests.
          const tcp = authored ? authored.tcp : derivation!.tcp ?? root.getObjectByName('tool0') ?? null;
          expect([4, 6]).toContain(axes.length); expect(tcp).not.toBeNull();
          for (const offset of [false, true]) {
            axes.forEach((drive, i) => { drive.Offset = offset ? [15, -12, 23, 31, -17, 42][i] : 0; });
            tree.root.updateWorldMatrix(true, true);
            // The authored-rig chain is unchanged by plan-2566: no frame refusal is filled,
            // and every bit equals the calculation with the rigidity check bypassed.
            const chain = unchangedChain(root, axes, tcp, allDrives, {})!;
            expect(chain, `${file}/${root.name}`).not.toBeNull();
            record(`${file}/${root.name}, offsets=${offset}`, chain);
            if (file === resolve(library, 'FanucCRX-10iA-L.glb')) {
              // Golden bits use a separate pre-guard calculation, not unchangedChain's spy.
              const golden = crxChainWithoutRigidityCheck(root, axes, tcp!, allDrives);
              expect(bits(chain), `CRX golden bits, offsets=${offset}`).toEqual(bits(golden));
            }
          }
        }
      } finally { disposeAuthoring(tree.root); }
    }, 60_000);
  }

  for (const carried of [false, true]) it(`shared robotTree, carried=${carried}`, () => {
    const tree = robotTree(carried);
    try {
      const axes = initDrives(tree), root = carried ? tree : tree.getObjectByName('Robot')!;
      const chain = unchangedChain(root, axes, tree.getObjectByName('Snap-ZP-robottcp-robot')!)!;
      expect(chain).not.toBeNull(); record(`robotTree carried=${carried}`, chain);
    } finally { disposeAuthoring(tree); }
  });

  it('shared addressedRobotTree', () => {
    const tree = addressedRobotTree();
    try {
      const axes = initDrives(tree), root = tree.getObjectByName('Robot')!;
      const chain = unchangedChain(root, axes, tree.getObjectByName('TCP')!)!;
      expect(chain).not.toBeNull(); record('addressedRobotTree', chain);
    } finally { disposeAuthoring(tree); }
  });

  it('shared productGoldenRig with a tilted tool and moved/rotated base', () => {
    const f = productGoldenRig();
    try {
      const chain = unchangedChain(f.root, f.robot.getAxisDrives(), f.robot.getTcpNode())!;
      expect(chain).not.toBeNull(); record('productGoldenRig', chain);
      expectScenePose(f.root, f.robot.getTcpNode()!, chain, [0, 0, 0, 0, 0, 0]);
    } finally { f.dispose(); }
  });

  for (const placed of [false, true]) it(`shared robotDerivedTcpFixture, placed=${placed}`, async () => {
    const f = await robotDerivedTcpFixture(placed);
    try {
      await f.attach();
      // Measure both authored and tool TCPs directly; no Commercial provider is
      // needed to replace the robot's derived-TCP getter in this public test.
      const toolTcp = f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence);
      expect(toolTcp).not.toBeNull();
      for (const [name, tcp] of [['authored', f.robot.getTcpNode()], ['tool', toolTcp]] as const) {
        expect(tcp).not.toBeNull();
        const chain = unchangedChain(f.robot.node, f.robot.getAxisDrives(), tcp, f.host.drives)!;
        expect(chain).not.toBeNull(); record(`derived TCP placed=${placed}, ${name}`, chain);
      }
    } finally { f.dispose(); }
  }, 60_000);

  for (const carried of [false, true]) for (const nested of [false, true]) {
    it(`shared baked robotPlacementFixture, carried=${carried}, nested=${nested}`, async () => {
      const f = await robotPlacementFixture(carried, nested);
      try {
        for (const [i, robot] of f.robots.entries()) {
          const chain = unchangedChain(robot.node, robot.getAxisDrives(), robot.getTcpNode(), f.host.drives)!;
          expect(chain).not.toBeNull(); record(`baked carried=${carried}, nested=${nested}, instance=${i}`, chain);
        }
      } finally { f.dispose(); }
    }, 60_000);
  }
});
