// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-program-gate.ts — the licence gate of the robot program export
 * (plan-773 E3, decided by Thomas 2026-10-23).
 *
 * > Rig and solve from `'free'`; **the program export only in the `'pro'` tier
 * > and only in a hosted delivery.** A local export would be the back door
 * > around the runtime licence (ADR-022/023), and an exported robot program is
 * > a delivery artifact for a real machine.
 *
 * ## Why the gate lives HERE and not in the Phase 5 tool
 *
 * There will be two callers, not one: `web_robot_program_export` (F18) and the
 * download button on the IKPath inspector (F19). A gate inside the MCP tool
 * would leave the button ungated, and the second caller is always the one that
 * gets forgotten. So the gate sits at the ONE function both of them must
 * traverse — {@link ikPathToProgram} calls it before it reads a single
 * waypoint — and this module exists separately only so the verdict can be
 * reported (tier, delivery, reason) without producing a program.
 *
 * Nothing in Phase 5 has to introduce it afterwards, which was the point of
 * deciding E3 before the converter was written rather than after.
 *
 * ## What counts as "hosted"
 *
 * `hostedDeploy` is written by the hosted deploy generator itself
 * (`generateHostedSettings`, plan-640) and a project file cannot set it — it is
 * the one flag that distinguishes a real hosted deploy from any other
 * served-project boot. That is the delivery ADR-022/023 permits.
 *
 * The dev server is admitted as well, and that is a deliberate reading rather
 * than a loophole: ADR-022/023 constrains what reaches a CUSTOMER, and
 * `RV_SERVE_INFO` is `null` in every built bundle by construction (Vite
 * `define` sets it for the `serve` command only — `rv-serve-info.ts`), so no
 * delivered artifact can take this branch. Without it the feature would be
 * undevelopable and unmeasurable on the engineering machine, which is exactly
 * where plan-773 R1 requires it to be measured.
 *
 * Everything else — a CONNECT-embedded build, a `file://` kiosk, a private
 * deploy without the hosted flag — is `'local'` and is refused.
 */

import { ikSolverRegistry, type IKTier } from '../engine/rv-ik-solver';
import { getAppConfig } from '../rv-app-config';
import { RV_SERVE_INFO } from '../rv-serve-info';
import { isRobotMoveInstruction, robotProgramInstructions, type RobotMoveInstruction,
  type RobotProgram, type RobotProgramRefusal } from './rv-robot-program';

/** How this viewer was delivered, as far as the export is allowed to care. */
export type RobotProgramDelivery = 'hosted' | 'dev' | 'local';

/** The gate's answer — always complete, so a caller can report it verbatim. */
export interface RobotProgramGateVerdict {
  /** True only when a program may be produced. */
  allowed: boolean;
  /** The solver tier that was read. */
  tier: IKTier;
  /** The delivery form that was read. */
  delivery: RobotProgramDelivery;
  /** Why not — null exactly when {@link allowed} is true. */
  refusal: RobotProgramRefusal | null;
}

/** Which of the three delivery forms this runtime is. See the module header. */
export function robotProgramDelivery(): RobotProgramDelivery {
  if (getAppConfig().hostedDeploy === true) return 'hosted';
  if (RV_SERVE_INFO !== null) return 'dev';
  return 'local';
}

/**
 * May this runtime produce a robot program at all?
 *
 * Read in this order on purpose: the tier is the licence statement, the
 * delivery is the channel. A `'free'` user on a hosted deploy should be told
 * about the tier, not about hosting.
 */
export function robotProgramExportGate(axisKinds?: RobotProgram['AxisKinds']): RobotProgramGateVerdict {
  const tier = ikSolverRegistry.tier;
  const delivery = robotProgramDelivery();

  if (tier !== 'pro') {
    return {
      allowed: false,
      tier,
      delivery,
      refusal: {
        code: 'tier',
        message: `Exporting a robot program needs the "pro" solver tier; this viewer runs "${tier}". `
          + 'The numbers in an exported program come out of the licensed solver, and the program is a '
          + 'delivery artifact for a real machine — so it is not produced in a degraded form. '
          + 'Rigging, solving and authoring waypoints stay available at this tier.',
      },
    };
  }

  if (delivery === 'local') {
    return {
      allowed: false,
      tier,
      delivery,
      refusal: {
        code: 'delivery',
        message: 'Exporting a robot program is available in a hosted delivery only (ADR-022/023: IK is a '
          + 'hosted-only runtime from Community upwards). This build is delivered locally, so the export '
          + 'is declined here rather than produced where nobody can verify the tool frame against the '
          + 'machine. Open the same project on the hosted viewer to export it.',
      },
    };
  }

  const refusal = robotProgramAxisRefusal(axisKinds);
  return { allowed: refusal === null, tier, delivery, refusal };
}

/** Shared by source preflight and final export; no producer may hide a linear axis. */
export function robotProgramAxisRefusal(kinds?: RobotProgram['AxisKinds']): RobotProgramRefusal | null {
  return kinds && (kinds.length !== 6 || kinds.some(k => k !== 'revolute'))
    ? { code: 'kinematics', message: 'robot program export supports 6-axis robots only' }
    : null;
}

/** A measured F21 breach is fatal in either mode; unavailable remains a vendor decision. */
export function robotProgramFkRefusal(fk: RobotProgram['FkCheck']): RobotProgramRefusal | null {
  return fk?.status === 'breached' ? {
    code: 'fk',
    message: 'The forward-kinematics check on the first waypoint failed: '
      + `${fk.reason} The joint angles this export would write do not put the tool where `
      + 'the waypoint is, so no program is produced. Re-rig the robot (ik.robot.rig) '
      + 'and check web_query("ik.robot.verifyFk", {path}) before exporting again.',
  } : null;
}

export interface RobotProgramCheckOptions {
  axisBased: boolean;
  vendor?: string;
  /** SEW always emits PTP as joints; future vendors describe their actual output here. */
  emitsCartesian?: (move: RobotMoveInstruction) => boolean;
  requireCheckedToolPose?: boolean;
}

/**
 * Common final gate for every source and vendor, including all subroutines.
 * Runtime-produced programs carry Source and recheck the licence at emission.
 * Hand-built regression fixtures make no runtime claim and retain their public
 * formatting API. No FK claim passes with a warning (wrapper decision 24.11.).
 * The old E9 axis-based exception applies only to motions actually emitted as
 * joints: LIN remains Cartesian even when axisBased is true.
 */
export function checkRobotProgram(prog: RobotProgram, options: RobotProgramCheckOptions): RobotProgramRefusal | null {
  if (prog.refusal) return prog.refusal;
  if (prog.Source) {
    const runtime = robotProgramExportGate(prog.AxisKinds);
    if (!runtime.allowed) return runtime.refusal;
    if (!prog.AxisKinds) return { code: 'kinematics', message: 'robot program export supports 6-axis robots only' };
  }
  const axes = robotProgramAxisRefusal(prog.AxisKinds);
  if (axes) return axes;
  const all = robotProgramInstructions(prog);
  const moves = all.filter(isRobotMoveInstruction);
  if (moves.some(m => m.JointAngles.length !== 6)) {
    return { code: 'kinematics', message: 'robot program export supports 6-axis robots only' };
  }
  const prefix = options.vendor ? `${options.vendor}: ` : '';
  if (prog.Instructions.length === 0) {
    return { code: 'angles', message: `${prefix}this program has no waypoints, so there is nothing to format. `
      + 'Add waypoints to the IKPath (ik.target.add) before exporting.' };
  }
  const unusable = moves.map((m, i) => m.AnglesSource === 'none' || m.JointAngles.some(a => !Number.isFinite(a))
    ? `#${i} ${m.Comment || '(unnamed)'}` : null).filter((s): s is string => s !== null);
  if (unusable.length) {
    return { code: 'angles', message: `${prefix}${unusable.length} waypoint(s) carry no usable joint vector — `
      + `${unusable.join(', ')}. Their angles would be formatted as six zeros, which is a perfectly `
      + 'valid-looking joint vector and would drive a real robot to its home pose. Make them reachable '
      + '(ik.target.set) or remove them; the program is not emitted in a degraded form.' };
  }
  const frames = prog.Frames ?? [];
  if (new Set(frames.map(f => f.Name)).size !== frames.length
    || frames.some(f => !f.Name || !Number.isInteger(f.Version) || f.Version < 0
      || ![...f.PositionMm, ...f.RotationQuat].every(Number.isFinite)
      || Math.abs(Math.hypot(...f.RotationQuat) - 1) > 1e-6)
    || moves.some(m => m.FrameName !== undefined && !frames.some(f => f.Name === m.FrameName))) {
    return { code: 'frame', message: `${prefix}a frame is invalid, duplicated or unresolved; name one immutable frame per motion.` };
  }
  const subs = prog.Subprograms ?? [];
  if (new Set(subs.map(s => s.Name)).size !== subs.length
    || subs.some(s => !s.Name)
    || all.some(m => m.Kind === 'Call' && !subs.some(s => s.Name === m.Subprogram))) {
    return { code: 'subprogram', message: `${prefix}a subprogram name is duplicated, empty or unresolved.` };
  }
  const fk = prog.FkCheck;
  const breached = robotProgramFkRefusal(fk);
  if (breached) return breached;
  const cartesian = options.emitsCartesian ?? ((m: RobotMoveInstruction) => m.MoveType === 'LIN' || !options.axisBased);
  if (options.requireCheckedToolPose && prog.ToolPose && (
    ![...prog.ToolPose.PositionMm, ...prog.ToolPose.RotationQuat].every(Number.isFinite)
    || Math.abs(Math.hypot(...prog.ToolPose.RotationQuat) - 1) > 1e-6)) {
    return { code: 'toolchain', message: `${prefix}ToolPose must be finite with a unit quaternion.` };
  }
  if (options.requireCheckedToolPose && (!prog.ToolPose || fk?.status !== 'ok') && moves.some(cartesian)) {
    const warning = 'tool pose not verified: no checked flange-to-TCP pose is available.';
    if (!prog.Warnings.includes(warning)) prog.Warnings.push(warning);
    return { code: 'toolchain', message: `${prefix}Cartesian motions require a checked ToolPose and an ok FK check.` };
  }
  if (fk && fk.status !== 'ok' && moves.some(cartesian)) {
    return { code: 'toolchain', message: `${prefix}a Cartesian export carries the whole tool chain into every pose, and `
      + `this robot's tool chain is not vouched for (${fk.reason}). Only a pure joint-motion program `
      + 'can be emitted without a checkable tool pose (axisBased = true).' };
  }
  if (!fk || !prog.ToolPose) {
    const warning = 'tool pose not verified: no checked flange-to-TCP pose is available.';
    if (!prog.Warnings.includes(warning)) prog.Warnings.push(warning);
  }
  return null;
}
