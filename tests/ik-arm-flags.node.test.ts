// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Euler, Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { DriveDirection as D, directionToGltfAxis } from '../src/core/engine/rv-coordinate-utils';
import { RVDrive } from '../src/core/engine/rv-drive';
import { chainFromAxisDrives } from '../src/core/engine/rv-robot-rig';
import { ikSolverRegistry, solvePieperForRobot, type JointChainParams } from '../src/core/engine/rv-ik-solver';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { deriveOpwAdapter, opwForward, pieperAnglesToDrives } from '../src/core/engine/rv-opw-adapter';
import { chainFk, orientationErrorDeg, positionErrorMm, type Quat, type Vec3 } from '../src/core/engine/rv-robot-fk';
import { reachableSolutions, solutionsWithinLimits } from '../src/core/engine/rv-ik-solution-utils';
import { eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';

const { classifyArmConfiguration: classify, ARM_FLAGS_DISTANCE_TOLERANCE_MM,
  ARM_FLAGS_ANGLE_TOLERANCE_RAD, ARM_FLAGS_ANGLE_TOLERANCE_DEG,
  ARM_FLAGS_DISPLAY_DISTANCE_TOLERANCE_MM, ARM_FLAGS_DISPLAY_ANGLE_TOLERANCE_DEG,
  ARM_FLAGS_DISPLAY_ANGLE_TOLERANCE_RAD, armConfigurationLabels,
  axisLimitProximity } = await import('../src/core/engine/rv-ik-arm-flags');

const DEG = Math.PI / 180;
type Row = readonly [readonly number[], string];
// Fixed raw core degrees, elbowInUnityX=false, b=0, no turn_corr trigger.
// Target: OPW FK of [25,-35,70,40,55,-20] degrees. Independent paper inverse
// calculated these rows; no classifier or inverse solver generates expectations.
const IRB: readonly Row[] = [
  [[25, -35, 70, 40, 55, -20], 'front/up/noflip'],
  [[25, 27.639435090, -49.724392294, 32.626567742, 102.421349287, 13.541393965], 'front/down/noflip'],
  [[-155, -36.383500355, 69.555616865, -145.487835602, 111.669417778, 19.947004342], 'back/up/noflip'],
  [[-155, 25.786709514, -49.280009159, -144.171926124, 64.095547916, -11.804712439], 'back/down/noflip'],
  [[25, -35, 70, 220, -55, -200], 'front/up/flip'],
  [[25, 27.639435090, -49.724392294, 212.626567742, -102.421349287, -166.458606035], 'front/down/flip'],
  [[-155, -36.383500355, 69.555616865, 34.512164398, -111.669417778, -160.052995658], 'back/up/flip'],
  [[-155, 25.786709514, -49.280009159, 35.828073876, -64.095547916, -191.804712439], 'back/down/flip'],
];
const AUTONOX: readonly Row[] = [
  [[25, -35, 70, 40, 55, -20], 'front/up/flip'],
  [[25, 34.776387433, -49.017045975, 31.953988300, 95.787082319, 9.299780227], 'front/down/flip'],
  [[-155, -45.914822576, 55.252027466, -148.213746276, 91.622125328, 6.705927543], 'back/up/flip'],
  [[-155, 6.251400992, -34.269073441, -142.755684020, 60.459353595, -14.847054698], 'back/down/flip'],
  [[25, -35, 70, 220, -55, -200], 'front/up/noflip'],
  [[25, 34.776387433, -49.017045975, 211.953988300, -95.787082319, -170.700219773], 'front/down/noflip'],
  [[-155, -45.914822576, 55.252027466, 31.786253724, -91.622125328, -173.294072457], 'back/up/noflip'],
  [[-155, 6.251400992, -34.269073441, 37.244315980, -60.459353595, -194.847054698], 'back/down/noflip'],
];

function chainFrom(pos: number[][], dirs: D[], rotations: Quat[] = []): JointChainParams {
  return {
    axisHomePos: new Float64Array(pos.flat()),
    axisHomeRot: new Float64Array(pos.flatMap((_, i) => rotations[i] ?? [0, 0, 0, 1])),
    axisDir: new Float64Array(dirs.flatMap(d => directionToGltfAxis(d).toArray())),
    tcpLocalOffset: [0, 0, 0], tcpLocalRot: [0, 0, 0, 1],
  };
}
const rigs = [
  { name: 'IRB2400-like (opw-adapter)', rows: IRB,
    sign: [-1, -1, -1, 1, -1, 1], offset: [0, 0, 90, 0, 0, 0],
    make: () => chainFrom([[0, 0, 0], [.1, 0, .615], [0, 0, .705], [0, 0, .135], [.755, 0, 0], [.085, 0, 0]],
      [D.RotationZ, D.RotationY, D.RotationY, D.RotationX, D.RotationY, D.RotationX]) },
  { name: 'Autonox-like (opw-adapter, A1 Home Ry(90deg))', rows: AUTONOX,
    sign: [-1, 1, 1, 1, 1, 1], offset: [0, 0, -90, 0, 0, 0],
    make: () => chainFrom([[0, 0, 0], [.15, .5, 0], [0, .4, 0], [0, .1, 0], [.54, 0, 0], [.0995, 0, 0]],
      [D.RotationY, D.RotationZ, D.RotationZ, D.RotationX, D.RotationZ, D.RotationX],
      [new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2).toArray() as Quat]) },
] as const;
const label = (v: ReturnType<typeof classify>) => `${v.shoulder}/${v.elbow}/${v.wrist}`;

function adapterOf(chain: JointChainParams) {
  const adapter = deriveOpwAdapter(chain);
  if ('rejected' in adapter) throw new Error(adapter.rejected);
  return adapter;
}
function expectSamePose(chain: JointChainParams, values: number[], target: ReturnType<typeof chainFk>['tcp']) {
  const pose = chainFk(chain, values).tcp;
  expect(positionErrorMm(pose.pos, target.pos)).toBeLessThan(.001);
  expect(orientationErrorDeg(pose.quat, target.quat)).toBeLessThan(.001);
}

afterEach(() => { ikSolverRegistry.register(null); vi.unstubAllGlobals(); });

describe('physical arm flags: fixed raw-slot oracles (plan-2664)', () => {
  for (const rig of rigs) {
    it(`${rig.name}: eight explicit theta -> drive -> FK -> fixed labels`, () => {
      const chain = rig.make(), before = structuredClone(chain), adapter = adapterOf(chain);
      expect([...adapter.sign]).toEqual(rig.sign);
      adapter.offsetDeg.forEach((v, i) => expect(v).toBeCloseTo(rig.offset[i], 9));
      const convert = (theta: readonly number[]) => theta.map((t, i) => rig.sign[i] * t + rig.offset[i]);
      const target = chainFk(chain, convert(rig.rows[0][0])).tcp;
      // Independent canonical target closes through B * Tchain * C as well.
      const paper = opwForward(adapter.params, rig.rows[0][0].map(t => t * DEG));
      const mapped = new Matrix4().compose(new Vector3(...target.pos), new Quaternion(...target.quat), new Vector3(1, 1, 1))
        .premultiply(adapter.baseFromChain).multiply(adapter.tcpToOpwFlange);
      expect(positionErrorMm(new Vector3().setFromMatrixPosition(mapped).toArray() as Vec3, paper.pos)).toBeLessThan(.001);
      expect(orientationErrorDeg(new Quaternion().setFromRotationMatrix(mapped).toArray() as Quat, paper.quat)).toBeLessThan(.001);
      for (const [theta, expected] of rig.rows) {
        const drives = convert(theta); // Explicit degrees, not radians or raw core slots.
        pieperAnglesToDrives(adapter, theta, new Float64Array(6)).forEach((v, i) => expect(v).toBeCloseTo(drives[i], 9));
        expectSamePose(chain, drives, target);
        expect(label(classify(chain, drives))).toBe(expected);
        expect(classify(chain, drives).metrics.wristReference).toBe('spherical');
      }
      expect(chain).toEqual(before);
    });

    it(`${rig.name}: ReverseDirection A2/A3/A5 + all six offsets + arbitrary base pose`, () => {
      const original = rig.make(), changed = structuredClone(original);
      const offsets = [15, -12, 23, 31, -17, 42];
      const reversed = [1, 2, 4];
      // Exact command reparameterization: H'=H R(d,offset), d'=r*d,
      // q'=r*(q-offset). Thus every physical axis frame stays identical.
      for (let i = 0; i < 6; i++) {
        const dir = new Vector3().fromArray(original.axisDir, i * 3);
        const home = new Quaternion().fromArray(original.axisHomeRot, i * 4)
          .multiply(new Quaternion().setFromAxisAngle(dir, offsets[i] * DEG));
        changed.axisHomeRot.set(home.toArray(), i * 4);
        if (reversed.includes(i)) changed.axisDir.set(dir.negate().toArray(), i * 3);
      }
      const base = new Quaternion().setFromEuler(new Euler(.4, -.7, 1.1));
      changed.axisHomePos.set(new Vector3().fromArray(changed.axisHomePos).applyQuaternion(base).add(new Vector3(1.3, -.8, 2.1)).toArray());
      changed.axisHomeRot.set(base.clone().multiply(new Quaternion().fromArray(changed.axisHomeRot)).toArray());
      const adapter = adapterOf(changed);
      for (const [theta, expected] of rig.rows) {
        const q = theta.map((t, i) => rig.sign[i] * t + rig.offset[i]);
        const drive = q.map((v, i) => (reversed.includes(i) ? -1 : 1) * (v - offsets[i]));
        expect(label(classify(changed, drive))).toBe(expected);
        // Deriving a new adapter must map the final values back consistently,
        // even though its own base/roll gauge can absorb A1/A6 home offsets.
        const mappedTheta = drive.map((v, i) => adapter.sign[i] * (v - adapter.offsetDeg[i]));
        const converted = [...pieperAnglesToDrives(adapter, mappedTheta, new Float64Array(6))];
        converted.forEach((v, i) => expect(v).toBeCloseTo(drive[i], 10));
        const before = chainFk(original, q), after = chainFk(changed, drive);
        before.frames.forEach((frame, i) => {
          const pos = new Vector3(...frame.pos).applyQuaternion(base).add(new Vector3(1.3, -.8, 2.1));
          expect(positionErrorMm(pos.toArray() as Vec3, after.frames[i].pos)).toBeLessThan(.001);
          expect(orientationErrorDeg(base.clone().multiply(new Quaternion(...frame.quat)).toArray() as Quat, after.frames[i].quat)).toBeLessThan(.001);
        });
      }
    });

    it(`${rig.name}: reachable/deduped/limited lists retain labels after reindexing and turn normalization`, () => {
      const chain = rig.make();
      const values = rig.rows.map(([theta]) => theta.map((t, i) => rig.sign[i] * t + rig.offset[i]));
      const input = values.map((angles, i) => ({ angles, reachable: i !== 0 && i !== 4 }));
      input.push({ angles: values[1].map(v => v + 360), reachable: true });
      const reachable = reachableSolutions(input);
      expect(reachable.length).toBe(6);
      expect(reachable.map(v => label(classify(chain, v)))).toEqual([1, 2, 3, 5, 6, 7].map(i => rig.rows[i][1]));
      // A1's [-30,30] removes the back solutions; reference forces A4 +360.
      const limits = values[1].map((currentPosition, i) => ({ Direction: D.RotationX,
        UseLimits: i === 0, LowerLimit: -30, UpperLimit: 30, currentPosition: currentPosition + (i === 3 ? 360 : 0) }));
      const filtered = solutionsWithinLimits(reachable, limits);
      expect(filtered.rejected).toBe(4);
      expect(filtered.kept.map(v => label(classify(chain, v)))).toEqual([rig.rows[1][1], rig.rows[5][1]]);
      const target = chainFk(chain, values[0]).tcp;
      filtered.kept.forEach(v => expectSamePose(chain, v, target));
    });
  }

  it('uses the real drive capture with Offset and ReverseDirection, without moving the scene to classify', () => {
    const authored = rigs[0].make(), root = new Object3D();
    const directions = [D.RotationZ, D.RotationY, D.RotationY, D.RotationX, D.RotationY, D.RotationX];
    const offsets = [15, -12, 23, 31, -17, 42], reverse = [1, 2, 4];
    let parent = root;
    const drives = directions.map((Direction, i) => {
      const node = new Object3D(); node.position.fromArray(authored.axisHomePos, i * 3);
      parent.add(node); parent = node;
      const drive = new RVDrive(node);
      Object.assign(drive, { Direction, Offset: offsets[i], ReverseDirection: reverse.includes(i) });
      drive.initDrive(); return drive;
    });
    root.updateWorldMatrix(true, true);
    Object.assign(drives[0], { UseLimits: true, LowerLimit: -720, UpperLimit: 720 });
    const chain = chainFromAxisDrives(root, drives, parent)!;
    // The remaining axes acquire synthetic solver bounds despite UseLimits=false.
    expect([...chain.jointLimits!.upper]).toEqual([720, 360, 360, 360, 360, 360]);
    expect(axisLimitProximity(drives, [0, 359, -359, 360, -360, 0]).some(axis => axis.nearLimit)).toBe(false);
    const before = JSON.stringify(root.toJSON());
    for (const [theta, expected] of IRB) {
      const commands = theta.map((t, i) => (reverse.includes(i) ? -1 : 1) * (rigs[0].sign[i] * t + rigs[0].offset[i]) - offsets[i]);
      expect(label(classify(chain, commands))).toBe(expected);
      expectSamePose(chain, commands, chainFk(authored, theta.map((t, i) => rigs[0].sign[i] * t + rigs[0].offset[i])).tcp);
    }
    expect(JSON.stringify(root.toJSON())).toBe(before);
  });

  it.each([true, false])('classifies final solutions from the adapter/legacy entry point, adapter=%s', adapted => {
    const chain = rigs[0].make(), adapter = adapterOf(chain);
    const offsets = [15, -12, 23, 31, -17, 42];
    const values = IRB.map(([theta]) => theta.map((t, i) => rigs[0].sign[i] * t + rigs[0].offset[i]));
    const robot = { WristType: 'Spherical', TcpOrientationSource: 'TcpNode',
      getJointChain: () => chain, getPieperJointChain: () => chain,
      getOpwAdapter: () => adapted ? adapter : null,
      getOpwParams: () => ({ ...adapter.params, elbowInUnityX: true, toolOffset: [0, 0, 0] }),
      getAxisDrives: () => offsets.map(Offset => ({ Offset })), hasToolTcp: () => false,
    } as unknown as RVRobotIK;
    ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false,
      solvePieper: () => IRB.map(([theta], i) => ({ reachable: true,
        angles: adapted ? [...theta] : values[i].map((v, j) => v + offsets[j]) })),
    });
    const target = chainFk(chain, values[0]).tcp;
    const solved = solvePieperForRobot(robot, target.pos, target.quat)!;
    expect(solved.every(s => s.reachable)).toBe(true);
    expect(solved.map(s => label(classify(chain, s.angles)))).toEqual(IRB.map(row => row[1]));
  });
});

function verticalChain() {
  return chainFrom([[0, 0, 0], [0, 0, .4], [0, 0, .6], [0, 0, .7], [0, 0, 0], [0, 0, .08]],
    [D.RotationZ, D.RotationY, D.RotationY, D.RotationZ, D.RotationY, D.RotationZ]);
}

it('keeps zero-offset front/up when the local A2 frame is turned over', () => {
  const chain = verticalChain();
  chain.axisHomePos.set([-.54, 0, 0], 9);
  const changed = structuredClone(chain);
  // Turn the A2 frame by Rx(pi) and compensate at A3. This reverses
  // physicalLocalAxis(1) while every physical link stays in place.
  changed.axisHomeRot.set([1, 0, 0, 0], 4);
  changed.axisDir[4] *= -1;
  changed.axisHomePos[8] *= -1;
  changed.axisHomeRot.set([-1, 0, 0, 0], 8);
  for (const j1 of [0, 110, -170]) {
    const q = [j1, 0, 0, 0, -40, 0];
    expectSamePose(changed, q, chainFk(chain, q).tcp);
    for (const rig of [chain, changed]) expect(label(classify(rig, q))).toBe('front/up/noflip');
  }
});

describe('numerical geometry bands and inclusive display bands, with explicit units', () => {
  it('keeps 0.01 mm / 0.0001 rad geometry bands and exports separate 1 mm / 0.5 deg display bands', () => {
    expect(ARM_FLAGS_DISTANCE_TOLERANCE_MM).toBe(.01);
    expect(ARM_FLAGS_ANGLE_TOLERANCE_RAD).toBe(1e-4);
    expect(ARM_FLAGS_ANGLE_TOLERANCE_DEG).toBeCloseTo(.00572957795, 10);
    expect(ARM_FLAGS_DISPLAY_DISTANCE_TOLERANCE_MM).toBe(1);
    expect(ARM_FLAGS_DISPLAY_ANGLE_TOLERANCE_DEG).toBe(.5);
    expect(ARM_FLAGS_DISPLAY_ANGLE_TOLERANCE_RAD).toBeCloseTo(.5 * DEG, 12);
  });
  it.each([0, 180])('stretched/folded arm, wrist on A1, A4 parallel/antiparallel A6 (A3=%s)', a3 => {
    expect(label(classify(verticalChain(), [0, 0, a3, 0, 0, 0]))).toBe('undetermined/undetermined/undetermined');
  });
  it('a zero shoulder projection is undetermined even away from the A1 line', () => {
    const chain = verticalChain(); chain.axisHomePos[4] = .2;
    const flags = classify(chain, [0, 0, 0, 0, 40, 0]);
    expect(flags.shoulder).toBe('undetermined');
    expect(flags.metrics.shoulderRadiusMm).toBeCloseTo(200, 8);
    expect(flags.wrist).toBe('flip');
  });
  it.each([-.6, -.4, .4, .6])('uses the 0.5 deg display band for signed elbow and wrist metrics (%s deg)', q => {
    const determined = Math.abs(q) > .5;
    for (const center of [0, 180]) {
      const elbow = classify(verticalChain(), [0, 0, center + q, 0, 40, 0]);
      expect(Math.abs(elbow.metrics.elbowSignedSin!)).toBeCloseTo(Math.abs(Math.sin(q * DEG)), 12);
      const elbowPositive = center === 0 ? q < 0 : q > 0;
      expect(elbow.elbow).toBe(determined ? elbowPositive ? 'up' : 'down' : 'undetermined');
      const wrist = classify(verticalChain(), [0, 20, 40, 0, center + q, 0]);
      expect(Math.abs(wrist.metrics.wristSignedSin!)).toBeCloseTo(Math.abs(Math.sin(q * DEG)), 12);
      const wristPositive = center === 0 ? q < 0 : q > 0;
      expect(wrist.wrist).toBe(determined ? wristPositive ? 'noflip' : 'flip' : 'undetermined');
    }
  });
  it.each([-.005, -.02, -.9, -1, -1.1, .005, .02, .9, 1, 1.1])('uses a 1 mm shoulder projection display band at %s mm', mm => {
    // Move W, not A2: this changes only s, never the shoulder's reference gauge.
    const chain = verticalChain(); chain.axisHomePos[9] = mm / 1000;
    const actual = classify(chain, [0, 0, 0, 0, 40, 0]);
    expect(actual.metrics.shoulderProjectionMm).toBeCloseTo(mm, 12);
    expect(actual.shoulder).toBe(Math.abs(mm) <= 1 ? 'undetermined' : mm > 0 ? 'front' : 'back');
  });
  it.each([-.5, .5])('preserves the narrow-band labels for a %s mm shoulder offset (R2 #2)', mm => {
    const chain = verticalChain(); chain.axisHomePos[3] = mm / 1000;
    // Mirrored poses keep the same physical labels on either shoulder gauge.
    // At -0.5 mm, widening the reference band to 1 mm would incorrectly give
    // back/up/noflip, despite an unambiguous s = 82.4 mm.
    const sign = Math.sign(mm), q = [0, -sign * 25.44639949406054, sign * 40, 0, -40, 0];
    const actual = classify(chain, q);
    expect(actual.metrics.shoulderProjectionMm).toBeCloseTo(82.4, 8);
    expect(label(actual)).toBe('front/down/noflip');
  });
  it.each([-.5, .5])('keeps the A1 axial-height reference numerical at %s mm', mm => {
    const chain = verticalChain(); chain.axisHomePos.set([.1, 0, mm / 1000], 3);
    const actual = classify(chain, [0, 0, 40, 0, -40, 0]);
    expect(actual.metrics.armNormal![1]).toBeCloseTo(Math.sign(mm), 12);
  });
  it('does not widen the ortho-parallel arm geometry checks to the display band', () => {
    for (const i of [1, 2]) {
      const chain = verticalChain();
      // 0.1 deg is inside the display band but outside the numerical geometry band.
      chain.axisDir.set([0, -Math.cos(.1 * DEG), Math.sin(.1 * DEG)], i * 3);
      const actual = classify(chain, [0, 20, 40, 0, -40, 0]);
      expect(actual.shoulder).toBe('undetermined');
      expect(actual.elbow).toBe('undetermined');
      expect(actual.metrics.armNormal).toBeNull();
    }
  });
  it.each([8, 11])('keeps a 0.5 mm arm segment geometrically valid (position component %s)', index => {
    const chain = verticalChain(); chain.axisHomePos[index] = .0005;
    const actual = classify(chain, [0, 0, 40, 0, -40, 0]);
    expect(index === 8 ? actual.metrics.upperArmLengthMm : actual.metrics.forearmLengthMm).toBeCloseTo(.5, 10);
    expect(actual.metrics.elbowSignedSin).toBeCloseTo(-Math.sin(40 * DEG), 12);
    expect(actual.elbow).toBe('down');
  });
  it('does not widen the A4/A5 parallelism or the wrist-reference distance bands', () => {
    const chain = verticalChain();
    chain.axisDir.set([0, -Math.sin(.1 * DEG), Math.cos(.1 * DEG)], 12);
    const actual = classify(chain, [0, 20, 40, 0, 0, 0]);
    expect(actual.metrics.wristPointM).not.toBeNull();
    expect(actual.metrics.wristReference).toBe('spherical');
    const offset = verticalChain(); offset.axisHomePos[16] = .0005;
    const nonSpherical = classify(offset, [0, 20, 40, 0, -40, 0]);
    expect(nonSpherical.metrics.wristToAxis6Mm).toBeCloseTo(.5, 10);
    expect(nonSpherical.metrics.wristReference).toBe('offset-a4-a5');
    const gap = verticalChain(); gap.axisHomePos[12] = .0005;
    const skew = classify(gap, [0, 20, 40, 0, -40, 0]);
    expect(skew.metrics.wristLineGapMm).toBeCloseTo(.5, 10);
    expect(skew.metrics.wristReference).toBe('offset-a4-a5');
  });
  it('does not confuse command zero with wrist alignment (gate #2 counterexample)', () => {
    const chain = chainFrom([[0, 0, 0], [-.06, -.12, .4], [0, 0, .6], [-.09, 0, .7], [0, 0, 0], [0, 0, .08]],
      [D.RotationZ, D.RotationY, D.RotationY, D.RotationZ, D.RotationY, D.RotationZ],
      [['z', .3], ['y', .2], ['y', .8], ['z', -.4], ['y', .6], ['z', .7]].map(([axis, angle]) =>
        new Quaternion().setFromAxisAngle(axis === 'y' ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1), angle as number).toArray() as Quat));
    const zero = classify(chain, [0, 0, 0, 0, 0, 0]);
    expect(zero.metrics.wristCrossSin).toBeCloseTo(.564642473395, 10);
    expect(zero.wrist).toBe('noflip');
    for (const a5 of [.6 / DEG, (.6 - Math.PI) / DEG]) {
      expect(classify(chain, [0, 0, 0, 0, a5, 0]).wrist).toBe('undetermined');
    }
  });
  it('does not let chainFk silently replace an invalid solution by its home pose', () => {
    for (const values of [[], [NaN, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, Infinity]]) {
      const flags = classify(verticalChain(), values);
      expect(label(flags)).toBe('undetermined/undetermined/undetermined');
      expect(flags.metrics.refusal).toBeTruthy();
    }
  });
  it('leaves shoulder/elbow undetermined if the wrist-reference lines are parallel', () => {
    const chain = verticalChain(); chain.axisDir.set([0, 0, -1], 12);
    expect(label(classify(chain, [0, 20, 40, 0, 0, 0]))).toBe('undetermined/undetermined/undetermined');
    expect(classify(chain, [0, 20, 40, 0, 0, 0]).metrics.wristReference).toBe('undetermined');
  });
});

describe('arm label output boundary (D2/D5)', () => {
  it.each([false, true])('gates only the label output, released=%s', released => {
    vi.stubGlobal('__RV_RELEASED_GATES__', released ? ['robot.armConfiguration'] : []);
    const chain = rigs[0].make(), q = IRB[0][0].map((t, i) => rigs[0].sign[i] * t + rigs[0].offset[i]);
    const before = structuredClone(chain), valuesBefore = [...q];
    const flags = classify(chain, q), flagsBefore = structuredClone(flags);
    expect(label(flags)).toBe('front/up/noflip');
    expect(armConfigurationLabels(flags)).toEqual(released
      ? { shoulder: 'front', elbow: 'up', wrist: 'noflip' } : undefined);
    expect(axisLimitProximity([{ Direction: D.RotationZ, UseLimits: true, LowerLimit: -180, UpperLimit: 180 }], [179])[0].nearLimit).toBe(true);
    expect(flags).toEqual(flagsBefore);
    expect(chain).toEqual(before);
    expect(q).toEqual(valuesBefore);
    // Classification stays available, including singularity labels, with either gate state.
    const singular = classify(verticalChain(), [0, 0, 0, 0, 0, 0]);
    expect(label(singular)).toBe('undetermined/undetermined/undetermined');
    expect(armConfigurationLabels(singular)).toEqual(released
      ? { shoulder: 'undetermined', elbow: 'undetermined', wrist: 'undetermined' } : undefined);
  });
  it('reads the gate at output time for already computed flags', () => {
    const flags = classify(verticalChain(), [0, -25, 40, 0, -40, 0]);
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(armConfigurationLabels(flags)).toBeUndefined();
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.armConfiguration']);
    expect(armConfigurationLabels(flags)).toEqual({ shoulder: flags.shoulder, elbow: flags.elbow, wrist: flags.wrist });
  });
});

it('keeps classification, label output and limit proximity outside every startup graph (plugins 10)', () => {
  for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
    expect(eagerGraphPaths(resolve(REPO_ROOT, entry), { metric: 'full' }).some(p => p.endsWith('/rv-ik-arm-flags.ts')), entry).toBe(false);
  }
});
