// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { RobotPointCommandTools, ikTargetSet, ikTargetReorder, ikTargetSolve, m4, deg2, pos3, deg3, persistenceNote, rawPathArray, localPoseUnder, type IkEdit } from '../../core/hmi/robot-point-command-tools';
export { ikTargetSet, ikTargetReorder, ikTargetSolve } from '../../core/hmi/robot-point-command-tools';

import { componentCreateViaDescriptors, pathCreate as ikPathCreate, pathCreateTarget } from '../../core/hmi/rv-component-create-via';
import { robotStopDescriptor, robotSelectFirstProblemDescriptor, robotQuickDescriptors } from '../../core/hmi/robot-command-descriptors';
import { robotPathCommandDescriptors } from '../../core/hmi/robot-path-command-descriptors';
import { inputRefusal, robotInput, robotAddress, robotComponent, resolveBoundPath, resolveRobotPoint } from '../../core/hmi/robot-path-command-resolution';
import { robotReachCheckDescriptor } from '../../core/hmi/robot-reach-command';
import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from '../../core/hmi/usage-gate';

/**
 * rv-mcp-robot-tools — the `web_robot_*` family (plan-773 Phases 1 and 2).
 *
 * ## Why an own family and not `authorable: true` (decision E6)
 *
 * `web_component_add` is gone, and `web_editor_add_component` offers only types
 * whose registry capabilities declare `authorable: true` — which `RobotIK`,
 * `IKPath` and `IKTarget` deliberately do not. A rig is a TRANSACTION, not a
 * field: six axis references in order, a TCP, a wrist type and seven kinematic
 * constants, each of which is wrong on its own. An "Add Component ▸ RobotIK"
 * that produced an empty shell would create exactly the half-rigged robot the
 * five `robot-ik-*` Problems entries exist to complain about. So the three
 * components stay un-authorable and the rig gets its own verb.
 *
 * ## The read tools are Unity's four, in web form (Phase 1)
 *
 * `web_robot_list` / `_get_chain` / `_get_state` / `_verify_fk` are the pendants
 * of `ik_get_chain`, `ik_get_state` and `ik_verify_fk` in
 * `Packages/io.realvirtual.professional/Runtime/IK/IKTools.cs`. Two differences
 * are intentional and not omissions:
 *
 * - Unity's `ik_solve_target` SELECTS a target to trigger the editor's solve.
 *   It has no web pendant here: a solving verb belongs with the path tools of
 *   Phase 3, and a read family that silently moved the robot would not be
 *   read-only.
 * - Unity's `ik_verify_fk` computes DH forward kinematics from the OPW
 *   parameters. {@link McpRobotTools.queryVerifyFk} computes it from the
 *   DERIVED JOINT CHAIN instead, because that chain is what the web actually
 *   solves and replays with, and because the OPW parameters of a cobot cannot
 *   express its wrist at all (see `rv-robot-rig.ts`). Verifying the model the
 *   viewer does not use would prove nothing.
 *
 * ## Frames are never guessed
 *
 * Every pose this file hands to or takes from a solver goes through
 * `solveFrameFor(wristType, chain)` and `targetPoseInBase(..., frame)`. There
 * are TWO solve frames (`rv-ik-solver.ts` header): the glTF chain frame for
 * `solveCobot` and Unity's mirrored frame for `solvePieper`. A tool that picked
 * one by hand would be the plan-772 defect again, in a new file.
 *
 * ## Tier is reported, never silently degraded (F7)
 *
 * Reading needs no solver, so every read tool answers at tier `'none'` and says
 * so. The one robot the public library ships is a COBOT and therefore needs
 * `'pro'` to live-solve; at `'free'` it can only replay. Every answer carries
 * `tier` and, where it matters, `tierVerdict` — the refusal is a sentence, not
 * an empty result.
 *
 * ## Every WRITE of this family is a view of an `ik.*` command
 *
 * The seven writing tools (`_rig_from_library` and the six path verbs) dispatch
 * `ik.robot.rig` / `ik.path.create` / `ik.target.add` / `_set` / `_remove` /
 * `_reorder` / `_solve` through {@link dispatchBoundCommand}; the routines they
 * used to be are the commands' `run()` bodies. Phase 5's `_program_export`
 * dispatches `ik.program.export` the same way although it is read-only, because
 * the IKPath inspector's Export button is its second caller. The wire args ARE the command
 * args, so nothing an agent can observe changed — except that a bound tool is
 * no longer listed separately in `tools/list`. The reasoning, and what
 * `macro: true` is worth today, is at the bottom of this file.
 */

import type { IkProgramExportArgs } from './rv-mcp-robot-program-export';
import { robotTools } from '../../core/engine/rv-robot-tools-port';
import { robotActivePaths } from '../../core/engine/rv-robot-active-path';
import { MOTION_GROUP_POINT_EDIT_HINT } from '../../core/engine/rv-robot-tools-types';
import { motionAuthorityOf } from '../../core/engine/rv-robot-motion-authority';
import { currentRobotToolWorld } from '../../core/engine/rv-robot-tool-pose';
import { robotToolChangeState } from '../../core/engine/rv-robot-tool-change-port';
import { resolveIKPathTarget } from '../../core/engine/rv-ik-path-target';
import { pointDeleteOps } from '../../core/hmi/point-delete-ops';
import { ikPointDeleteRefusal } from '../../core/hmi/ik-point-delete';
import { isAuthoredRemovalEligible } from '../../core/engine/rv-scene-loader';
import { beforeInsertion, homeDefault, pointReference, recordedPointArgs, replayPoint, solvePoint } from '../../core/hmi/robot-point-policy';
import { parentOfForRegistry } from '../../core/engine/rv-kinematic-logical-parents';
import { storedAnglesReach, type ReachProbeMemo } from './rv-mcp-robot-check';
import { checkPathWithCollision, checkPoseOfRobot, type PathCheckParams } from './rv-mcp-robot-collision';
import { moveTcp, runPath, type MoveTcpArgs } from './rv-mcp-robot-run';
import type { Object3D } from 'three';
import { Matrix4, Quaternion, Vector3 } from 'three';
import type { RVViewer } from '../../core/rv-viewer';
import { robotCommandRefusal } from '../../core/hmi/robot-command-gates';
import { robotHomeJointsDescriptor } from '../../core/hmi/robot-home-command';
import type { RVRobotIK } from '../../core/engine/rv-robot-ik';
import type { RVDrive } from '../../core/engine/rv-drive';
import type { RVIKPath } from '../../core/engine/rv-ik-path';
import { NodeRegistry } from '../../core/engine/rv-node-registry';
import { newNodeId, ROOT_OCCURRENCE } from '../../core/engine/rv-node-id';
import { ensureNamedTcpFeature, namedTcpState, namedTcpsReleased, selectTcpRefusal, selectTcpSpec, SELECT_TCP_COMMAND } from './rv-mcp-robot-tcp-tools';
import { refuseAddInPlacedContent, refuseComponentWithoutBakeLocation } from '../../core/engine/rv-placed-content';
import { getActivePersistenceTarget } from '../../core/hmi/rv-edit-target';
import {
  ikSolverRegistry, solveFrameFor, opwFrameReport, targetPoseInBase, preparePieperRobot, pieperToolTcpRefusal,
  type JointChainParams,
} from '../../core/engine/rv-ik-solver';
import { externalAxisValueForTarget, freezeRailFields, freezeRailSolve, frozenSolveOpts, isRailFrozen, keepFrozenMode, replayFrozenRail, railChainReport, railFieldsFor, railReport, railRequest, railSolveOpts, syncLiveRail, type RailFrozen } from './rv-mcp-robot-external';
import { isSerialChain } from '../../core/engine/rv-ik-solver';

import { deriveOpwAdapter } from '../../core/engine/rv-opw-adapter';
import { isRobotChainFrameFailure } from '../../core/engine/rv-robot-chain-diagnostic';
import { chainFk, orientationErrorDeg, positionErrorMm, type Quat, type Vec3 } from '../../core/engine/rv-robot-fk';
import {
  buildRobotIkRigFields, chainFromDerivation, chainGeometry, deriveSerialAxisChain, driveKindOf,
  estimateOpwFromChain, measureWristType,
  type OpwEstimate, type SerialChainDerivation, type WristVerdict,
} from '../../core/engine/rv-robot-rig';
import { buildWorldPose, eulerFromMatrix, parseTargetFields } from './rv-mcp-robot-pose';
import { externalAxisOf } from '../../core/engine/rv-external-axis-link';
import { createExternalAxisCommandDescriptors, withExternalAxisState } from './rv-mcp-external-axis-commands';
import { relativeAddress } from '../../core/engine/rv-reference-writer';
import type { RuntimeNodeSpec } from '../../core/engine/rv-scene-loader';

import { clearIkTargetProblem, IK_PROBLEM_CODES } from '../../core/hmi/problems-store';
import {
  commandRegistry,
  CommandError,
  type CommandContext,
  type CommandArgType,
  type CommandDescriptor,
  type CommandImpl,
  type CommandMcpMirror,
  type CommandRegistry,
} from '../../core/hmi/rv-command-registry';
import {
  valueOrThrowToolJson,
} from '../../core/hmi/rv-command-context';

// ─── The `ik.*` command ids (plan-773 Phase 3 Nachtrag 2026-10-23) ───────

/** Create an IKPath in the active document, bound to a robot. Alias tool: `web_robot_path_create`. */
export const IK_PATH_CREATE_COMMAND = 'ik.path.create';
/** Add a waypoint to an IK path and solve it. Alias tool: `web_robot_target_add`. */
export const IK_TARGET_ADD_COMMAND = 'ik.target.add';
/** Set a scoped Grip reference through the same picker contract as the inspector. */
export const IK_TARGET_SET_GRIP_COMMAND = 'ik.target.setGrip';
/** Change a waypoint's pose and/or fields. Alias tool: `web_robot_target_set`.
 * Joint-limit rejected poses require both allowUnreachable and storeUnreachablePose;
 * they store empty AxisPos. A frozen-payload FK mismatch always refuses. */
export const IK_TARGET_SET_COMMAND = 'ik.target.set';
/** Drop a waypoint from an IK path. Alias tool: `web_robot_target_remove`. */
export const IK_TARGET_REMOVE_COMMAND = 'ik.target.remove';
/** Move a waypoint inside the order. Alias tool: `web_robot_target_reorder`. */
export const IK_TARGET_REORDER_COMMAND = 'ik.target.reorder';
/** Solve a waypoint and drive the robot onto it. Alias tool: `web_robot_solve_target`. */
export const IK_TARGET_SOLVE_COMMAND = 'ik.target.solve';
/** Derive and write a complete RobotIK. Alias tool: `web_robot_rig_from_library`. */
export const IK_ROBOT_RIG_COMMAND = 'ik.robot.rig';
const RIG_ROOT_REFUSAL = 'Rig needs a robot root node: group the robot under one node first (editor.reparent)';
/**
 * Export an IK path as a vendor robot program (plan-773 Phase 5, F18/F19).
 * Alias tool: `web_robot_program_export`; the robot program export window's
 * preview and download are views of the SAME command.
 * Programs without signals need no I/O map. With signals and several CONNECT
 * robot interfaces, choose "I/O numbers from" in the window or pass `interface`.
 *
 * `readOnly: true` and therefore NOT `macro: true`: the export re-solves every
 * waypoint but writes nothing — no drive moves, no extras, no document op (see
 * `rv-ik-path-to-program.ts`, "What this port does NOT do: write to the
 * scene"). It is bound all the same, because a binding is what gives the
 * download button and the tool ONE implementation and keeps the tool out of
 * `tools/list`.
 */
export const IK_PROGRAM_EXPORT_COMMAND = 'ik.program.export';

/** Every `ik.*` command id — for `preload` and for the family's own tests. */
export const IK_COMMAND_IDS: readonly string[] = [
  IK_ROBOT_RIG_COMMAND, IK_PATH_CREATE_COMMAND, IK_TARGET_ADD_COMMAND, IK_TARGET_SET_COMMAND,
  IK_TARGET_SET_GRIP_COMMAND, IK_TARGET_REMOVE_COMMAND, IK_TARGET_REORDER_COMMAND, IK_TARGET_SOLVE_COMMAND,
  IK_PROGRAM_EXPORT_COMMAND, 'ik.path.run', 'ik.path.stop', 'ik.robot.stop', 'ik.robot.teach', 'ik.robot.goTo', 'ik.path.selectFirstProblem', 'ik.robot.moveTcp', SELECT_TCP_COMMAND, 'ik.path.check',
  'ik.robot.setHomeJoints',
];

/** The disclaimer every rig answer carries: a derived rig is measured, not certified. */
export const RIG_DISCLAIMER =
  'A derived rig is measured off the robot\'s own scene graph, not read from a datasheet. '
  + 'Verify it with ik.robot.verifyFk before you trust a pose, and read the opw.confidence field: '
  + '"seed-only" means the OPW parameters are a solver seed, not kinematic data.';

export class McpRobotTools extends RobotPointCommandTools {
  constructor(getViewer: () => RVViewer | undefined, options: { registerCommands?: boolean } = {}) {
    super(getViewer);
    // Bridge discovery needs the family; internal command bodies must not register it.
    if (options.registerCommands !== false) ensureIkCommandsRegistered();
  }

  /**
   * What this tier can do with THIS robot — the sentence, not a boolean.
   *
   * The library's only robot is a cobot, so `'free'` plus `'NonSpherical'` is
   * the case a first-time user hits, and "replay only" has to be said out loud
   * rather than shown as an empty solutions list (R7).
   */
  private tierVerdict(wristType: string, serial = false): string {
    if (serial) return ikSolverRegistry.canSolveChain
      ? 'Serial-chain solver available (free/pro); live robot budget applies.'
      : 'Serial-chain solver unavailable; replay stored AxisPos.';
    const tier = ikSolverRegistry.tier;
    if (tier === 'none') {
      return 'No solver is loaded (open-source or unlicensed build): this robot can replay baked AxisPos '
        + 'but cannot be solved live. Reading and rigging work; solving does not.';
    }
    if (wristType === 'NonSpherical' && !ikSolverRegistry.canSolveCobot) {
      return `Tier "${tier}" carries the analytic Pieper solver only. This robot has a NON-SPHERICAL wrist `
        + 'and needs the numerical cobot solver (Pro) to be solved live; until then it replays baked '
        + 'AxisPos. This is the case for the library robot FanucCRX-10iA-L, which ships rigged (RobotIK) with a '
        + 'demo IKPath "Robotpath" whose targets carry baked AxisPos, so it replays on every tier.';
    }
    return `Tier "${tier}" can solve this robot live (${ikSolverRegistry.maxRobots} robot(s) concurrently).`;
  }

  /** Same measured-or-stored preparation as the runtime. */
  private opwReadback(robot: RVRobotIK | null, path: string): { opwUsable: boolean; opwUnusableReason: string | null } {
    const failure = this.problemsFor(path).find(p => p.code === IK_PROBLEM_CODES.opwUnusable);
    const reason = !robot ? 'RobotIK is unavailable.'
      : pieperToolTcpRefusal(robot) ?? (failure ? failure.detail
        : preparePieperRobot(robot) ? null
          : `No usable analytic model: ${robot.getOpwAdapterRejection() ?? 'joint chain or finite stored OPW parameters unavailable'}.`);
    return { opwUsable: reason === null, opwUnusableReason: reason };
  }

  private robot(path?: string) {
    const registry = this.viewer?.registry;
    const hit = robotInput(registry, path, 'RobotIK', undefined, true);
    if ('error' in hit) return hit;
    return { path: hit.path, address: hit.address, robot: registry!.componentOn<RVRobotIK>(hit.node, 'RobotIK')! };
  }

  // ─── Phase 1 — reading (F1-F4, F7) ─────────────────────────────────────

  async queryList(): Promise<string> {
    const all = this.robots();
    if (!this.viewer?.registry) return JSON.stringify({ error: 'No model is loaded.' });
    return JSON.stringify({
      ...this.tierBlock(),
      count: all.length,
      robots: all.map(({ path, instance }) => {
        const axes = instance.getAxisDrives();
        const chain = instance.getJointChain();
        const paths = instance.getPaths();
        return {
          path,
          name: instance.node.name,
          axisCount: axes.length,
          axisKinds: axes.map(d => driveKindOf(d.Direction) === 'rotary' ? 'R' : 'P'),
          solver: isSerialChain(chain) ? 'chain' : instance.WristType === 'Spherical' ? 'pieper' : 'cobot',
          wristType: instance.WristType,
          chainDerived: chain !== null,
          tcpResolved: instance.getTcpNode() !== null,
          ...this.opwReadback(instance, path),
          elbowInUnityX: instance.ElbowInUnityX,
          solveFrame: solveFrameFor(instance.WristType, chain),
          ikPaths: paths.map((p: RVIKPath) => ({
            path: this.viewer?.registry?.getPathForNode(p.node) ?? p.node.name,
            targets: p.targets.length,
            targetsWithAngles: p.targets.filter((t) => t.hasReplayAngles(axes.length)).length,
          })),
          problems: this.problemsFor(path),
          tierVerdict: this.tierVerdict(instance.WristType, isSerialChain(chain)),
        };
      }),
    });
  }

  async queryGetChain(
    path?: string,
  ): Promise<string> {
    const hit = this.robot(path);
    if ('error' in hit) return JSON.stringify({ error: hit.error, ...this.tierBlock() });
    const { robot } = hit;
    const registry = this.viewer?.registry;
    const axes = robot.getAxisDrives();
    const chain = robot.getJointChain();

    const base = robot.node;
    base.updateWorldMatrix(true, false);
    const invBase = new Matrix4().copy(base.matrixWorld).invert();
    const localOf = (node: Object3D): [number, number, number] => {
      const m = new Matrix4().copy(invBase).multiply(node.matrixWorld);
      return pos3([m.elements[12], m.elements[13], m.elements[14]]);
    };

    let prev = base;
    const axisRows = axes.map((d: RVDrive, i: number) => {
      // Segment length from the previous axis, in mm — Unity's `segmentMm`.
      const a = d.node.matrixWorld.elements;
      const b = prev.matrixWorld.elements;
      const dx = a[12] - b[12], dy = a[13] - b[13], dz = a[14] - b[14];
      prev = d.node;
      return {
        index: i,
        name: d.node.name,
        path: registry?.getPathForNode(d.node) ?? null,
        direction: d.Direction,
        kind: driveKindOf(d.Direction),
        reverseDirection: d.ReverseDirection,
        worldPos: pos3([a[12], a[13], a[14]]),
        localPos: localOf(d.node),
        currentAngleDeg: driveKindOf(d.Direction) === 'rotary' ? deg2(d.currentPosition) : null,
        ...(driveKindOf(d.Direction) === 'linear' ? { currentPositionMm: deg2(d.currentPosition) } : {}),
        segmentMm: Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz) * 10000) / 10,
        useLimits: d.UseLimits,
        limitsDeg: d.UseLimits && driveKindOf(d.Direction) === 'rotary' ? [d.LowerLimit, d.UpperLimit] : null,
        ...(driveKindOf(d.Direction) === 'linear' ? { limitsMm: d.UseLimits ? [d.LowerLimit, d.UpperLimit] : null } : {}),
      };
    });

    const tcpNode = robot.getTcpNode();
    const geom = chain && !isSerialChain(chain) ? chainGeometry(chain) : null;
    const wrist = geom ? measureWristType(geom) : null;

    return JSON.stringify({
      ...this.tierBlock(),
      path: hit.path,
      name: robot.node.name,
      wristType: robot.WristType,
      elbowInUnityX: robot.ElbowInUnityX,
      solveFrame: solveFrameFor(robot.WristType, chain),
      robotBase: {
        worldPos: pos3([base.matrixWorld.elements[12], base.matrixWorld.elements[13], base.matrixWorld.elements[14]]),
      },
      axisCount: axes.length,
      axisKinds: axes.map(d => driveKindOf(d.Direction) === 'rotary' ? 'R' : 'P'),
      solver: isSerialChain(chain) ? 'chain' : robot.WristType === 'Spherical' ? 'pieper' : 'cobot',
      axes: axisRows,
      ...railChainReport(robot, registry),
      tcp: tcpNode
        ? {
          name: tcpNode.name,
          path: registry?.getPathForNode(tcpNode) ?? null,
          worldPos: pos3([tcpNode.matrixWorld.elements[12], tcpNode.matrixWorld.elements[13], tcpNode.matrixWorld.elements[14]]),
          localPos: localOf(tcpNode),
          localOffsetFromFlange: chain ? pos3(chain.tcpLocalOffset) : null,
        }
        : null,
      chainDerived: chain !== null,
      wristMeasurement: wrist
        ? { wristPointLocal: pos3(geom!.wrist), offsetMm: Math.round(wrist.offsetMm * 10) / 10, verdict: wrist.wristType, evidence: wrist.evidence }
        : null,
      opwParams: robot.getOpwParams(),
      opwFrame: isSerialChain(chain) ? this.unriggedOpwFrameReport(chain) : opwFrameReport(robot),
      problems: this.problemsFor(hit.path),
      tierVerdict: this.tierVerdict(robot.WristType, isSerialChain(chain)),
    });
  }

  /** plan-2807: the named-TCP refusal lives in rv-mcp-robot-tcp-tools.ts; this binds the robot lookup. */
  selectTcpRefusal(path: string, tcp: string, apply: boolean): string | null { return selectTcpRefusal(this.viewer, p => this.robot(p), path, tcp, apply); }

  async queryGetState(
    path?: string,
  ): Promise<string> {
    const hit = this.robot(path);
    if ('error' in hit) return JSON.stringify({ error: hit.error, ...this.tierBlock() });
    const { robot } = hit;
    const registry = this.viewer?.registry;
    await ensureNamedTcpFeature(this.viewer, 'command:ik.robot.state');
    return robot.withTcpState((tcp, tcpSource) => {
      const axes = robot.getAxisDrives();
      const chain = robot.getAxisDrives().length === 6 && robot.WristType === 'Spherical' ? robot.getPieperJointChain() : robot.getJointChain();
      const angles = axes.map((d: RVDrive) => deg2(d.currentPosition));

      robot.node.updateWorldMatrix(true, false);
      const fk = chain ? chainFk(chain, angles) : null;
      const toolWorld = this.currentToolWorld(robot);
      // The provider selects the port; its registered occurrence identifies the
      // hosting socket, including a tool coupled outside the declared socket.
      const toolOccurrence = tcpSource === 'tool' && tcp ? registry?.docOccurrenceOf(tcp) : null;
      const toolRoot = toolOccurrence ? registry?.rootOfOccurrence(toolOccurrence) : null;
      const toolAddress = toolRoot ? registry?.getAddressForNode(toolRoot) ?? null : null;
      const toolChange = robotToolChangeState(robot);
      const named = namedTcpState(robot, registry);

      // The declared tool pose in the robot frame, also used for new waypoints.
      let tcpActual: { pos: Vec3; quat: Quat } | null = null;
      if (toolWorld) {
        const p: Vec3 = [0, 0, 0];
        const q: Quat = [0, 0, 0, 1];
        targetPoseInBase(robot.node.matrixWorld, toolWorld, p, q, 'chain');
        tcpActual = { pos: p, quat: q };
      }

      const activePaths = robot.getPaths().map((p: RVIKPath) => ({
        path: registry?.getPathForNode(p.node) ?? p.node.name,
        pathIsActive: p.PathIsActive,
        currentTarget: p.CurrentTarget
          ? {
            name: p.CurrentTarget.node.name,
            path: registry?.getPathForNode(p.CurrentTarget.node) ?? null,
            axisPos: p.CurrentTarget.AxisPos.map(deg2),
            interpolation: p.CurrentTarget.InterpolationToTarget,
          }
          : null,
        lastTarget: p.LastTarget ? p.LastTarget.node.name : null,
        targets: p.targets.length,
      }));

      return JSON.stringify({
        ...this.tierBlock(),
        path: hit.path,
        name: robot.node.name,
        wristType: robot.WristType,
        jointAnglesDeg: angles,
        tcpSource,
        toolAddress,
        ...named,
        flangeState: toolChange?.flangeState ?? (tcpSource === 'tool' ? 'default' : 'empty'),
        coupledToolAddress: toolChange?.coupledTool ? registry?.getAddressForNode(toolChange.coupledTool) ?? null : null,
        releasedTools: toolChange?.releasedTools.map(({ tool, seat }) => ({
          toolAddress: registry?.getAddressForNode(tool) ?? null,
          seatAddress: registry?.getAddressForNode(seat) ?? null,
        })) ?? [],
        chainDerived: chain !== null,
        tcpFromChain: fk ? { pos: pos3(fk.tcp.pos), quat: fk.tcp.quat.map((v) => m4(v)) } : null,
        flangeFromChain: fk ? { pos: pos3(fk.flange.pos), quat: fk.flange.quat.map((v) => m4(v)) } : null,
        tcpFromScene: tcpActual ? { pos: pos3(tcpActual.pos), quat: tcpActual.quat.map((v) => m4(v)) } : null,
        tcpAgreementMm: fk && tcpActual ? Math.round(positionErrorMm(fk.tcp.pos, tcpActual.pos) * 10) / 10 : null,
        ikPaths: activePaths,
        problems: this.problemsFor(hit.path),
        tierVerdict: this.tierVerdict(robot.WristType, isSerialChain(chain)),
      });
    });
  }

  async queryVerifyFk(
    path?: string,
    targetPath?: string,
    anglesJson?: string,
  ): Promise<string> {
    const hit = this.robot(path);
    if ('error' in hit) return JSON.stringify({ error: hit.error, ...this.tierBlock() });
    const { robot } = hit;
    const chain = robot.getAxisDrives().length === 6 && robot.WristType === 'Spherical' ? robot.getPieperJointChain() : robot.getJointChain();
    if (!chain) {
      return JSON.stringify({
        error: 'No joint chain could be derived from this robot, so there is no forward kinematics to verify.',
        code: IK_PROBLEM_CODES.chainUnresolved,
        problems: this.problemsFor(hit.path),
        ...this.tierBlock(),
      });
    }

    // Where the joint vector comes from — stated in the answer, because the
    // three sources mean three different claims.
    let angles: number[];
    let source: 'anglesJson' | 'target-axispos' | 'current-drive-positions';
    let target: { name: string; path: string | null; node: Object3D } | null = null;

    if (anglesJson) {
      let parsed: unknown;
      try { parsed = JSON.parse(anglesJson); } catch { return JSON.stringify({ error: `anglesJson must be a JSON array of ${robot.getAxisDrives().length} numbers.` }); }
      if (!Array.isArray(parsed) || parsed.length !== robot.getAxisDrives().length || parsed.some((v) => !Number.isFinite(Number(v)))) {
        return JSON.stringify({ error: `anglesJson must contain ${robot.getAxisDrives().length} finite axis values (R: degrees, P: mm).` });
      }
      angles = parsed.slice(0, robot.getAxisDrives().length).map((v) => Number(v));
      source = 'anglesJson';
    } else if (targetPath) {
      const found = resolveRobotPoint(this.viewer?.registry, targetPath, undefined, robot);
      if ('error' in found) return JSON.stringify({ error: found.error, ...this.tierBlock() });
      target = { node: found.node, path: found.path, name: found.node.name };
      const t = found.target;
      if (!t.hasReplayAngles(robot.getAxisDrives().length)) {
        return JSON.stringify({
          error: `IKTarget "${t.node.name}" carries no usable AxisPos, so there is no joint vector to verify.`,
          code: IK_PROBLEM_CODES.targetNoAngles,
          ...this.tierBlock(),
        });
      }
      angles = t.AxisPos.slice(0, robot.getAxisDrives().length);
      source = 'target-axispos';
    } else {
      angles = robot.getAxisDrives().map((d: RVDrive) => d.currentPosition);
      source = 'current-drive-positions';
    }

    robot.node.updateWorldMatrix(true, false);
    const fk = chainFk(chain, angles);

    // Targets and current tool poses use the same declared solver semantics.
    const referenceWorld = target?.node.matrixWorld ?? this.currentToolWorld(robot);
    let reference: { pos: Vec3; quat: Quat } | null = null;
    if (referenceWorld) {
      const p: Vec3 = [0, 0, 0];
      const q: Quat = [0, 0, 0, 1];
      targetPoseInBase(robot.node.matrixWorld, referenceWorld, p, q, 'chain');
      reference = { pos: p, quat: q };
    }

    return JSON.stringify({
      ...this.tierBlock(),
      path: hit.path,
      name: robot.node.name,
      wristType: robot.WristType,
      anglesDeg: angles.map(deg2),
      anglesSource: source,
      frame: 'chain',
      frameNote: 'Poses are robot-local in the glTF/chain frame (IKSolveFrame "chain"). The Unity-frame pendant '
        + 'is reached through the named mirror in rv-coordinate-utils.ts, never by sign-flipping by hand.',
      tcpFromFk: { pos: pos3(fk.tcp.pos), quat: fk.tcp.quat.map((v) => m4(v)) },
      flangeFromFk: { pos: pos3(fk.flange.pos), quat: fk.flange.quat.map((v) => m4(v)) },
      axisFrames: fk.frames.map((f) => ({ axis: f.axis, pos: pos3(f.pos) })),
      reference: reference
        ? {
          node: target?.name ?? (!isSerialChain(chain) && robot.WristType === 'Spherical' && robot.effectiveTcpOrientationSource() === 'Flange'
            ? robot.getAxisDrives()[5]?.node.name : robot.getTcpNode()?.name) ?? null,
          kind: target ? 'IKTarget' : !isSerialChain(chain) && robot.WristType === 'Spherical' && robot.effectiveTcpOrientationSource() === 'Flange'
            ? 'flange plus ToolOffset' : 'TCP node',
          pos: pos3(reference.pos),
          quat: reference.quat.map((v) => m4(v)),
        }
        : null,
      positionErrorMm: reference ? Math.round(positionErrorMm(fk.tcp.pos, reference.pos, isSerialChain(chain) ? robot.node.matrixWorld.elements : undefined) * 100) / 100 : null,
      orientationErrorDeg: reference ? Math.round(orientationErrorDeg(fk.tcp.quat, reference.quat) * 100) / 100 : null,
      toolLengthM: m4(Math.sqrt(
        chain.tcpLocalOffset[0] ** 2 + chain.tcpLocalOffset[1] ** 2 + chain.tcpLocalOffset[2] ** 2,
      )),
      problems: this.problemsFor(hit.path),
    });
  }


  // ─── Phase 2 — rigging (F5, F6) ────────────────────────────────────────

  async queryRigDiagnose(
    path: string,
  ): Promise<string> {
    const registry = this.viewer?.registry;
    if (!registry) return JSON.stringify({ error: 'No model is loaded.' });
    const input = robotInput(registry, path);
    if ('error' in input) return JSON.stringify(input);
    const root = input.node;
    path = input.path;

    const derivation = deriveSerialAxisChain(root, registry.getAll<RVDrive>('Drive').map(entry => entry.instance),
      parentOfForRegistry(registry, this.viewer?.groups));
    // Same re-rooting as `rigRobot`: a frame refusal measured against a document
    // container is diagnosed on the container's single robot node instead.
    if (isRobotChainFrameFailure(derivation.failure) && this.isDocumentContainer(root, path)) {
      const top = this.singleRobotTop(root, getActivePersistenceTarget() === 'asset', derivation);
      if (top) return this.queryRigDiagnose(registry.getPathForNode(top)!);
    }
    const existing = registry.componentOn<RVRobotIK>(root, 'RobotIK') ?? null;

    // The chain to measure: the robot's own when it is already rigged (so the
    // diagnosis and the solver cannot disagree), otherwise one built from the
    // derived axes through a temporary rig — see `chainFromDerivation`.
    const chain = existing?.getJointChain() ?? chainFromDerivation(root, derivation);

    return JSON.stringify({
      ...this.tierBlock(),
      path,
      name: root.name,
      alreadyRigged: existing !== null,
      ...this.derivationReport(derivation, chain, existing),
      disclaimer: RIG_DISCLAIMER,
    });
  }

  /** A glTF scene / document root: a container, never a component destination. */
  private isDocumentContainer(root: Object3D, path: string): boolean {
    const viewer = this.viewer, registry = viewer?.registry;
    return !!viewer && !!registry && !registry.getGltfLocation(path)
      && (root === viewer.currentModelRoot || root === registry.rootOfOccurrence(ROOT_OCCURRENCE));
  }

  /** The container's single top node that holds every derived axis, or null. */
  private singleRobotTop(root: Object3D, asset: boolean, derivation: SerialChainDerivation): Object3D | null {
    const registry = this.viewer?.registry;
    if (!registry) return null;
    const top = root.children.filter(node => {
      const childPath = registry.getPathForNode(node);
      return childPath && (asset || registry.getGltfLocation(childPath) || node.userData.__rvAdded === true);
    });
    return top.length === 1 && derivation.axes.every(axis => {
      for (let node: Object3D | null = axis.node; node; node = node.parent) {
        if (node === top[0]) return true;
        if (node === root) break;
      }
      return false;
    }) ? top[0] : null;
  }

  /** The rig itself — the body of `ik.robot.rig`. JSON, `{error}` on refusal. */
  async rigRobot(path: string, wristType?: string, elbowInUnityX?: boolean, homeJoints?: number[] | null): Promise<string> {
    const viewer = this.viewer;
    const registry = viewer?.registry;
    if (!viewer || !registry) return JSON.stringify({ error: 'No model is loaded.' });
    const input = robotInput(registry, path);
    if ('error' in input) return JSON.stringify(input);
    const root = input.node;
    path = input.path;

    const wantWrist = (wristType ?? '').trim();
    if (wantWrist && wantWrist !== 'Spherical' && wantWrist !== 'NonSpherical') {
      return JSON.stringify({ error: `wristType must be "Spherical" or "NonSpherical", not "${wristType}".` });
    }

    const derivation = deriveSerialAxisChain(root, registry.getAll<RVDrive>('Drive').map(entry => entry.instance),
      parentOfForRegistry(registry, this.viewer?.groups));
    const failureAnswer = () => JSON.stringify({
      error: derivation.failure,
      code: IK_PROBLEM_CODES.chainUnresolved,
      path,
      rotaryDrives: derivation.rotaryCandidates.map((n) => n.name),
      otherDrives: derivation.nonRotaryCandidates.map((n) => n.name),
      hint: 'web_query("ik.robot.rigDiagnose", {path}) shows the same derivation read-only, with every measurement.',
      ...this.tierBlock(),
    });
    // A frame refusal is measured against the requested node. A document
    // container is first re-rooted onto its single robot node below (whose own
    // scale then drops out); every other failure is fatal here, as before.
    const frameRefusal = isRobotChainFrameFailure(derivation.failure);
    if (derivation.failure && !frameRefusal) return failureAnswer();

    // A glTF scene is a document container, never a component destination.
    // Resolve the actual robot node before measuring its frame or writing fields.
    if (this.isDocumentContainer(root, path)) {
      const { getActiveEditTarget, getActivePersistenceTarget } = await import('../../core/hmi/rv-edit-target');
      const target = getActiveEditTarget();
      const asset = getActivePersistenceTarget() === 'asset';
      const top = this.singleRobotTop(root, asset, derivation);
      if (top) return this.rigRobot(registry.getPathForNode(top)!, wristType, elbowInUnityX, homeJoints);
      // A frame refusal inside the container itself is the answer; never regroup for it.
      if (frameRefusal) return failureAnswer();

      // reparentNode has asset lineage only; a scene bake cannot encode a move.
      // Use the editor's reference-safe planner, never mutate the tree directly.
      if (asset && target.available && target.setFieldAsync) {
        const { getActiveAssetContext } = await import('../../core/editor/active-asset-store');
        const active = getActiveAssetContext();
        if (active?.viewer === viewer && target.documentKey === active.doc) {
          try {
            let answer = '';
            await active.doc.withTransaction('Rig robot (RobotIK)', async () => {
              const children = root.children.map(node => registry.getPathForNode(node));
              if (children.some(child => !child)) throw new Error(RIG_ROOT_REFUSAL);
              const robotPath = await active.doc.createEmptyNode(path, 'Robot');
              const moved = await active.doc.reparentNodes(children as string[], robotPath);
              if (moved.length !== children.length) throw new Error(RIG_ROOT_REFUSAL);
              answer = await this.rigRobot(robotPath, wristType, elbowInUnityX, homeJoints);
              const result = JSON.parse(answer);
              if (!result.ok) throw new Error(result.error ?? result.warning ?? RIG_ROOT_REFUSAL);
            });
            return answer;
          } catch (e) {
            return JSON.stringify({ error: e instanceof Error ? e.message : String(e), path, ...this.tierBlock() });
          }
        }
      }
      return JSON.stringify({ error: RIG_ROOT_REFUSAL, path, ...this.tierBlock() });
    }
    if (frameRefusal) return failureAnswer();

    const chain = chainFromDerivation(root, derivation);
    if (!chain) {
      return JSON.stringify({
        error: 'The six axes were found but no joint chain could be derived from them (a non-serial nesting, or a '
          + 'node without a parent). web_query("ik.robot.rigDiagnose", {path}) names the step that failed.',
        code: IK_PROBLEM_CODES.chainUnresolved,
        path,
        ...this.tierBlock(),
      });
    }

    const serial = isSerialChain(chain);
    const geom = serial ? null : chainGeometry(chain);
    const measured = geom ? measureWristType(geom) : null;
    const wrist: WristVerdict | undefined = !measured ? undefined : wantWrist
      ? {
        wristType: wantWrist as 'Spherical' | 'NonSpherical',
        overridden: true,
        offsetMm: measured.offsetMm,
        evidence: `Caller override: ${wantWrist}. The MEASUREMENT says ${measured.wristType} — ${measured.evidence}`,
      }
      : measured;
    const estimate = serial ? undefined : estimateOpwFromChain(chain, elbowInUnityX);

    const fields = buildRobotIkRigFields(registry, derivation, estimate, wrist);
    if ('error' in fields) return JSON.stringify({ error: fields.error, path, ...this.tierBlock() });

    // ONE write path: the extras editor's own per-field write, which is where
    // `web_execute("component.setFields", …)` lands too — so a rig is persisted exactly like an
    // inspector edit and saved by web_document_save / web_editor_save. The
    // readonly guard of `updateOverlayField` is why this does not go through it:
    // `WristType` and `ElbowInUnityX` are display-readonly by schema (nobody
    // should hand-type them) and this tool MEASURED them.
    const Axis = derivation.axes.map(drive => ({
      type: 'ComponentReference', componentType: 'Drive', address: registry.getAddressForNode(drive.node),
    }));
    if (Axis.some(axis => !axis.address)) return JSON.stringify({ error: 'A robot axis has no stored address.' });
    const TCP = derivation.tcp && registry.getAddressForNode(derivation.tcp);
    if (derivation.tcp && !TCP) return JSON.stringify({ error: 'The robot TCP has no stored address.' });
    const home = homeDefault(root, viewer.currentModelRoot, derivation.axes, chain, homeJoints);
    const written = await this.writeRigFields(path, { ...fields, ...(home.homeJoints ? { HomeJoints: home.homeJoints } : {}), Axis, ...(TCP ? { TCP: { address: TCP } } : {}) });
    if ('error' in written) return JSON.stringify({ error: written.error, path, ...this.tierBlock() });

    // Read the rig BACK off the live scene. A rig reported without this is a
    // claim; with it, it is a measurement (the house rule `web_editor_set_field`
    // states: ok only after the value came back from the live scene).
    const live = registry.componentOn<RVRobotIK>(root, 'RobotIK') ?? null;
    const liveAxes = live?.getAxisDrives().length ?? 0;
    const liveChain = live?.getJointChain() ?? null;
    const verified = live !== null && liveAxes === derivation.axes.length && liveChain !== null;

    return JSON.stringify({
      ok: verified, ...home,
      path,
      name: root.name,
      ...this.tierBlock(),
      verified,
      ...(verified ? {} : {
        warning: 'The RobotIK component was written but did not come back from the live scene as a complete rig '
          + '(all axes and a derivable chain). Read web_query("ik.robot.rigDiagnose", {path}) and the problems below before using it.',
      }),
      rig: {
        axes: derivation.axes.map((d, i) => ({ index: i, name: d.node.name, path: registry.getPathForNode(d.node), direction: d.Direction })),
        tcp: derivation.tcp ? { name: derivation.tcp.name, path: registry.getPathForNode(derivation.tcp), identifiedBy: derivation.tcpReason } : null,
        wristType: fields.WristType ?? null,
        wristOverridden: wantWrist.length > 0,
        elbowInUnityX: estimate?.params.elbowInUnityX ?? null,
        toolOffset: fields.ToolOffset ? pos3([fields.ToolOffset.x, fields.ToolOffset.y, fields.ToolOffset.z]) : null,
      },
      wristMeasurement: measured && wrist ? { offsetMm: Math.round(measured.offsetMm * 10) / 10, verdict: measured.wristType, evidence: wrist.evidence } : null,
      opw: estimate ? this.opwReport(estimate) : null,
      opwFrame: live && !serial ? opwFrameReport(live) : this.unriggedOpwFrameReport(chain),
      liveReadback: {
        componentPresent: live !== null,
        axesResolved: liveAxes,
        chainDerived: liveChain !== null,
        tcpResolved: live?.getTcpNode() !== null,
        ...this.opwReadback(live, path),
      },
      problems: this.problemsFor(path),
      tierVerdict: this.tierVerdict(fields.WristType ?? '', serial),
      nextStep: 'web_query("ik.robot.verifyFk", {path}) measures this rig against the scene; web_query("ik.robot.chain", {path}) prints it. '
        + 'Save it with web_document_save (or web_editor_save inside the asset editor) — an unsaved rig is lost on a scene change.',
      disclaimer: RIG_DISCLAIMER,
    });
  }

  /** The OPW block of an answer: numbers, provenance per field, and the verdict. */
  private opwReport(estimate: OpwEstimate): Record<string, unknown> {
    const p = estimate.params;
    return {
      confidence: estimate.confidence,
      ...(estimate.analyticRejection ? { analyticRejection: estimate.analyticRejection } : {}),
      unrepresentableOffsetMm: Math.round(estimate.unrepresentableOffsetMm * 10) / 10,
      params: { a1: m4(p.a1), a2: m4(p.a2), b: m4(p.b), c1: m4(p.c1), c2: m4(p.c2), c3: m4(p.c3), c4: m4(p.c4) },
      sources: estimate.sources,
      measurements: estimate.measurements.map((m) => ({
        name: m.name, value: m.unit === 'm' ? m4(m.value) : Math.round(m.value * 100) / 100, unit: m.unit, note: m.note,
      })),
      modelAssumptions: estimate.assumptions.map((m) => ({
        name: m.name, deviation: Math.round(m.value * 1000) / 1000, unit: m.unit, note: m.note,
      })),
      summary: estimate.summary,
    };
  }

  /** The derivation half shared by `_rig_diagnose` and the failure answers. */
  private unriggedOpwFrameReport(chain: JointChainParams | null): string {
    if (isSerialChain(chain)) return 'Serial chain; OPW does not apply';
    const result = chain ? deriveOpwAdapter(chain) : null;
    return opwFrameReport({
      getOpwAdapter: () => result && !('rejected' in result) ? result : null,
      getOpwAdapterRejection: () => result && 'rejected' in result ? result.rejected : 'joint chain unavailable',
    });
  }

  private derivationReport(
    derivation: SerialChainDerivation, chain: JointChainParams | null, existing: RVRobotIK | null,
  ): Record<string, unknown> {
    const registry = this.viewer?.registry;
    const geom = chain && !isSerialChain(chain) ? chainGeometry(chain) : null;
    const wrist = geom ? measureWristType(geom) : null;
    const estimate = chain && !isSerialChain(chain) ? estimateOpwFromChain(chain) : null;
    return {
      chainDerivable: chain !== null,
      opwFrame: existing && !isSerialChain(chain) ? opwFrameReport(existing) : this.unriggedOpwFrameReport(chain),
      derivation: {
        failure: derivation.failure,
        axes: derivation.axes.map((d, i) => ({
          index: i, name: d.node.name, path: registry?.getPathForNode(d.node) ?? null,
          direction: d.Direction, kind: driveKindOf(d.Direction),
        })),
        tcp: derivation.tcp
          ? { name: derivation.tcp.name, path: registry?.getPathForNode(derivation.tcp) ?? null, identifiedBy: derivation.tcpReason }
          : null,
        rotaryDrives: derivation.rotaryCandidates.map((n) => n.name),
        otherDrives: derivation.nonRotaryCandidates.map((n) => n.name),
      },
      wristMeasurement: wrist
        ? { offsetMm: Math.round(wrist.offsetMm * 10) / 10, verdict: wrist.wristType, evidence: wrist.evidence }
        : null,
      opw: estimate ? this.opwReport(estimate) : null,
      currentRig: existing
        ? {
          wristType: existing.WristType,
          elbowInUnityX: existing.ElbowInUnityX,
          axesResolved: existing.getAxisDrives().length,
          tcpResolved: existing.getTcpNode() !== null,
          ...this.opwReadback(existing, registry?.getPathForNode(existing.node) ?? NodeRegistry.computeNodePath(existing.node)),
          opwParams: existing.getOpwParams(),
        }
        : null,
      tierVerdict: this.tierVerdict(estimate?.confidence === 'seed-only' ? 'NonSpherical' : wrist?.wristType ?? existing?.WristType ?? 'Spherical', isSerialChain(chain)),
    };
  }

  /**
   * Write the rig onto the node and bring the live component up.
   *
   * Two steps, because they answer two questions. The extras editor's
   * `applyFieldToScene` + the active edit target make the values DURABLE (the
   * same route `web_execute("component.setFields", …)` takes, so one save verb covers both);
   * `constructComponentOnNode` makes them LIVE in this session, which is what
   * lets the read-back below be a measurement instead of an echo.
   */
  private async writeRigFields(
    nodePath: string, fields: Record<string, unknown>,
  ): Promise<{ ok: true } | { error: string }> {
    const viewer = this.viewer;
    const registry = viewer?.registry;
    const node = registry?.getNodeExact(nodePath);
    if (!viewer || !registry || !node) return { error: `No node at "${nodePath}".` };

    const { getActiveEditTarget } = await import('../../core/hmi/rv-edit-target');
    const target = getActiveEditTarget();
    if (!registry.getGltfLocation(nodePath)
      && (node === viewer.currentModelRoot || node === registry.rootOfOccurrence(ROOT_OCCURRENCE))) {
      return { error: RIG_ROOT_REFUSAL };
    }
    // No edit target (pre-boot, a test viewer): nothing can be persisted, so the
    // rig is made live only and the answer's `nextStep` says it is unsaved — the
    // behaviour before plan-2305. Nothing is attempted, so nothing fails silently.
    const persist = target.available;
    const setFieldAsync = target.setFieldAsync?.bind(target);
    if (persist && !setFieldAsync) {
      return { error: 'The rig requires an edit target that acknowledges each field write (setFieldAsync).' };
    }
    // plan-2305 B3: the planner's document persists through the scene bake — refuse
    // BEFORE anything is stamped when the bake has no place for this node. The
    // asset editor persists through the asset export (its own nodes have no
    // glTF index yet). Transient scenes use the same op guard as saved scenes.
    if (persist && (target.persistsTo === 'scene' || target.persistsTo === 'none')) {
      if (refuseComponentWithoutBakeLocation(registry, nodePath)) {
        return { error: `The rig cannot be persisted at "${nodePath}" (no bake location).` };
      }
    }

    // Keep both serialized and live values: transaction rollback reverses ops,
    // but the optimistic extras stamp is outside that op stream.
    const ud = node.userData as Record<string, unknown>;
    const hadExtras = Object.prototype.hasOwnProperty.call(ud, 'realvirtual');
    const previousExtras = ud['realvirtual'];
    const previousRig = (previousExtras as Record<string, Record<string, unknown>> | undefined)?.['RobotIK'];
    const live = registry.componentOn<RVRobotIK>(node, 'RobotIK');
    const liveFields = live as unknown as Record<string, unknown> | undefined;
    const previousLive = Object.keys(fields).map((field) => ({
      field, own: !!liveFields && Object.prototype.hasOwnProperty.call(liveFields, field), value: liveFields?.[field],
    }));

    // The extras stamp first — one clone-on-write, so memoised inspector and
    // hierarchy readers see a new object (the convention of `_addComponentWithFields`).
    const rv = { ...(ud['realvirtual'] as Record<string, unknown> | undefined) };
    rv['RobotIK'] = { ...(previousRig?.HomeJoints !== undefined ? { HomeJoints: previousRig.HomeJoints } : {}), ...fields };
    ud['realvirtual'] = rv;
    live?.invalidateKinematics?.();

    // Each acknowledgement is awaited inside one document history step.
    try {
      if (persist && setFieldAsync) {
        await target.withTransaction('Rig robot (RobotIK)', async () => {
          for (const [field, value] of Object.entries(fields)) {
            await setFieldAsync(nodePath, 'RobotIK', field, value, previousRig?.[field]);
          }
        });
      }
    } catch (e) {
      if (hadExtras) ud['realvirtual'] = previousExtras;
      else delete ud['realvirtual'];
      if (live?.reapplyConfig) live.reapplyConfig();
      else if (liveFields) {
        for (const { field, own, value } of previousLive) {
          if (own) liveFields[field] = value;
          else delete liveFields[field];
        }
      }
      viewer.markRenderDirty();
      return { error: `The rig could not be persisted: ${e instanceof Error ? e.message : String(e)}` };
    }

    // Live instance. `constructComponentOnNode` is the ONE construction path
    // outside the loader (it is what the editor's addComponent executor uses).
    try {
      const [{ constructComponentOnNode }, { buildInitContext }] = await Promise.all([
        import('../../core/engine/rv-scene-loader'),
        import('../../core/engine/rv-init-context'),
      ]);
      const { registry, signalStore, transportManager } = viewer;
      if (registry && signalStore && transportManager) {
        constructComponentOnNode(
          buildInitContext({ registry, signalStore, transportManager, scene: viewer.scene, events: viewer }),
          node, 'RobotIK', { ...fields },
        );
        viewer.features?.startForComponentTypes?.(['RobotIK']);
      }
    } catch (e) {
      return { error: `The rig was written but the live component could not be constructed: ${e instanceof Error ? e.message : String(e)}` };
    }
    viewer.markRenderDirty();
    return { ok: true };
  }

  // ─── Phase 3 — paths and waypoints (F8-F13) ────────────────────────────

  /** The command's argument-based gate, shared by UI enablement and execution. */
  addNodeRefusal(kind: 'robot' | 'path', path?: string): string | null {
    const gate = robotCommandRefusal('author', this.viewer!);
    if (gate) return gate;
    const found = kind === 'robot' ? this.robot(path) : resolveBoundPath(this.viewer?.registry, path);
    if ('error' in found) return found.error;
    return refuseAddInPlacedContent(this.viewer?.registry, found.path);
  }

  private pathDestination(robotPath?: string, parentPath?: string) {
    if (!this.viewer) return { error: 'No model is loaded.' };
    try { return pathCreateTarget(this.viewer, { robotPath, parentPath }); }
    catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  }

  pathCreateRefusal(robotPath?: string, parentPath?: string): string | null {
    const gate = robotCommandRefusal('author', this.viewer!);
    if (gate) return gate;
    const destination = this.pathDestination(robotPath, parentPath);
    return 'error' in destination ? destination.error : null;
  }

  /** The path creation itself — the body of `ik.path.create`. JSON, `{error}` on refusal. */
  async createPath(
    robotPath?: string, name?: string, loopPath?: boolean, speedOverride?: number,
    parentPath?: string, startOnPlay?: boolean, nodeId = newNodeId(), homeJoints?: number[] | null,
  ): Promise<string> {
    const destination = this.pathDestination(robotPath, parentPath);
    if ('error' in destination) return JSON.stringify({ error: destination.error, ...this.tierBlock() });
    const { hit, parent, parentPath: storagePath, address } = destination;

    const route = await this.editRoute();
    if ('error' in route) return JSON.stringify({ error: route.error, ...this.tierBlock() });

    const speed = Number(speedOverride);
    const leaf = uniqueChildName(parent, (name ?? '').trim() || 'IKPath');
    const spec: RuntimeNodeSpec = {
      parentPath: storagePath, name: leaf,
      position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
      components: {
        IKPath: {
          RobotIK: { type: 'ComponentReference', address, componentType: 'RobotIK' },
          Path: [],
          LoopPath: loopPath === true,
          SpeedOverride: Number.isFinite(speed) && speed > 0 ? speed : 1,
          // StartPath: the path runs by itself when the simulation starts (Play, editor test).
          StartPath: startOnPlay === true, DrawPath: true, DrawTargets: true, SetNewTCP: false,
        },
      },
    };
    const nodePath = `${storagePath}/${leaf}`;
    const home = homeDefault(hit.robot.node, this.viewer?.currentModelRoot, hit.robot.getAxisDrives(), hit.robot.getJointChain(), homeJoints);
    const edits: IkEdit[] = [{ kind: 'addNode', nodePath, spec, nodeId }];
    if (home.homeJoints) edits.push({ kind: 'setField', nodePath: hit.path, componentType: 'RobotIK',
      fieldName: 'HomeJoints', value: home.homeJoints, prev: hit.robot.node.userData.realvirtual?.RobotIK?.HomeJoints ?? [] });
    const committed = await this.commit(route, 'Create IK path', edits);
    if ('error' in committed) return JSON.stringify({ error: committed.error, ...this.tierBlock() });

    // Read it back off the live scene, the way the rig tool does: the question
    // is not "was an op accepted" but "does the robot see a path".
    const created = robotComponent(this.viewer?.registry, '#' + nodeId, 'IKPath');
    const live = created?.robot === hit.robot ? created : null;
    if (live) {
      // Activation is session state, not document state: undo/redo restores the node,
      // deliberately not its activation (with multiple paths the menu says 'Run path').
      if (robotTools.current) robotTools.current.touched(live.node);
      else robotActivePaths(this.viewer!.registry!).touch(this.viewer!.registry!, live.node);
    }
    return JSON.stringify({
      ok: live !== null,
      ...this.tierBlock(),
      path: nodePath,
      name: leaf,
      robot: hit.path,
      ...home, boundToRobot: live !== null,
      active: live !== null,
      ...(live ? {} : {
        warning: 'The IKPath node was created but its robot binding could not be established. Inspect IKPath.RobotIK.',
      }),
      targets: live?.targets.length ?? 0,
      axesAvailable: hit.robot.getAxisDrives().length,
      persistence: committed.persistence,
      ...persistenceNote(committed.persistence),
      nextStep: 'ik.target.add(pathPath) adds the first waypoint at the robot\'s current TCP pose; '
        + 'web_query("ik.path.inspect", {pathPath}) lists what is there.',
    });
  }

  async queryPathInspect(
    pathPath?: string,
  ): Promise<string> {
    const found = resolveBoundPath(this.viewer?.registry, pathPath);
    if ('error' in found) return JSON.stringify({ error: found.error, ...this.tierBlock() });
    const { ikPath, robot } = found;
    const chain = robot.getAxisDrives().length === 6 && robot.WristType === 'Spherical' ? robot.getPieperJointChain() : robot.getJointChain();
    robot.node.updateWorldMatrix(true, false);

    return JSON.stringify({
      ...this.tierBlock(),
      path: found.path,
      name: ikPath.node.name,
      robot: found.robotPath,
      wristType: robot.WristType,
      solveFrame: solveFrameFor(robot.WristType, chain),
      loopPath: ikPath.LoopPath,
      speedOverride: ikPath.SpeedOverride,
      pathIsActive: ikPath.PathIsActive,
      storedRefs: rawPathArray(ikPath.node).length,
      targetCount: ikPath.targets.length,
      targets: ikPath.targets.map((t, i) => this.targetRow(t, i, robot, chain)),
      problems: this.problemsFor(found.robotPath).concat(
        ikPath.targets.flatMap((t) => this.problemsFor(this.viewer?.registry?.getPathForNode(t.node) ?? '')),
      ),
      tierVerdict: this.tierVerdict(robot.WristType, isSerialChain(chain)),
    });
  }

  /** The `fieldsJson` of a recorded `ik.target.add` with the rail mode and value frozen to values (commands-mcp rule 6; `freezeRailFields`). */
  resolveRailFields(pathPath: string | undefined, fieldsJson: string | undefined, index?: number): string | undefined {
    const found = resolveBoundPath(this.viewer?.registry, pathPath);
    return 'error' in found ? fieldsJson : freezeRailFields(found.robot,
      beforeInsertion(this.viewer!.registry!, found.ikPath, clampIndex(index, rawPathArray(found.ikPath.node).length)), fieldsJson);
  }

  /** The waypoint creation itself — the body of `ik.target.add`. JSON, `{error}` on refusal. */
  /**
   * The frozen rail of a recorded `ik.target.add` (rule 6; `RailFrozen`): the pose, the seed, the mode and the start
   * value are exactly those of {@link addTarget}; undefined for a robot without an external axis (its line is unchanged).
   */
  resolveRailFrozenAdd(pathPath: string | undefined, positionJson: string | undefined, rotationJson: string | undefined, fieldsJson: string | undefined, index?: number): RailFrozen | undefined {
    const found = resolveBoundPath(this.viewer?.registry, pathPath);
    if ('error' in found) return undefined;
    const { ikPath, robot } = found;
    const link = externalAxisOf(robot);
    const fields = parseTargetFields(fieldsJson);
    const anchor = this.currentToolWorld(robot);
    if (!link || 'error' in fields || !anchor) return undefined;
    const pose = buildWorldPose(anchor, positionJson, rotationJson);
    if ('error' in pose) return undefined;
    const last = beforeInsertion(this.viewer!.registry!, ikPath, clampIndex(index, rawPathArray(ikPath.node).length));
    const { seed, kind } = pointReference(robot, last);
    const asked = railRequest(robot, fields.fields);
    const stored = last ? externalAxisValueForTarget(last) : null;
    return freezeRailSolve(robot, pose.world, seed, undefined, asked.mode ?? stored?.mode ?? 'Fixed', asked.mm ?? stored?.valueMm ?? link.drive.currentPosition, kind) ?? undefined;
  }

  async addTarget(
    pathPath?: string, positionJson?: string, rotationJson?: string, index?: number,
    name?: string, fieldsJson?: string, allowUnreachable?: boolean, railFrozenArg?: unknown, nodeId = newNodeId(), frozenAngles?: number[],
  ): Promise<string> {
    const found = resolveBoundPath(this.viewer?.registry, pathPath);
    if ('error' in found) return JSON.stringify({ error: found.error, ...this.tierBlock() });
    const { ikPath, robot } = found;
    const registry = this.viewer?.registry;
    if (!registry) return JSON.stringify({ error: 'No model is loaded.' });

    const refusal = refuseAddInPlacedContent(registry, found.path);
    if (refusal) return JSON.stringify({ error: refusal, ...this.tierBlock() });

    const route = await this.editRoute();
    if ('error' in route) return JSON.stringify({ error: route.error, ...this.tierBlock() });

    const fields = parseTargetFields(fieldsJson);
    if ('error' in fields) return JSON.stringify({ error: fields.error, ...this.tierBlock() });

    // The reference pose: the robot's current TCP, so "add a waypoint here" is
    // always a reachable default (the robot IS at that pose).
    const anchor = this.currentToolWorld(robot);
    if (!anchor) {
      return JSON.stringify({
        error: 'The robot has neither a TCP node nor six axis nodes, so there is no pose to place a waypoint at. '
          + 'Rig it first with ik.robot.rig.',
        code: IK_PROBLEM_CODES.chainUnresolved,
        ...this.tierBlock(),
      });
    }
    const pose = buildWorldPose(anchor, positionJson, rotationJson);
    if ('error' in pose) return JSON.stringify({ error: pose.error, ...this.tierBlock() });

    const prevRefs = rawPathArray(ikPath.node), at = clampIndex(index, prevRefs.length);
    const last = beforeInsertion(registry, ikPath, at);
    // A recorded line carries the frozen rail (rule 6): then neither the seed nor the rail value read live drive state.
    if (railFrozenArg != null && !isRailFrozen(railFrozenArg)) return JSON.stringify({ ok: false, code: 'invalid-rail-frozen', error: 'Invalid frozen rail data.' });
    const frozen = isRailFrozen(railFrozenArg) && (railFrozenArg.angles !== undefined || externalAxisOf(robot)) ? railFrozenArg : undefined;
    const reference = pointReference(robot, last);
    const solved = frozenAngles !== undefined ? replayPoint(robot, pose.world, frozenAngles, frozen?.mm ?? undefined)
      : frozen?.angles ? replayFrozenRail(robot, pose.world, frozen)
      : solvePoint(robot, pose.world, frozen ? { ...reference, seed: frozen.reference } : reference, undefined,
        frozen ? frozenSolveOpts(frozen) : railSolveOpts(robot, last, railRequest(robot, fields.fields)));
    if (frozen) keepFrozenMode(solved, frozen);
    if (!solved.reachable && (allowUnreachable !== true || solved.limitRejected > 0 || solved.refusalCode === 'frozen-angles-mismatch')) {
      return JSON.stringify({
        ok: false,
        ...this.tierBlock(),
        reachable: false,
        created: false,
        ...railReport(solved),
        refusal: solved.refusal,
        ...(solved.refusalCode === 'frozen-angles-mismatch' ? { error: `frozen-angles-mismatch: ${solved.refusal}` } : {}),
        ...(solved.refusalCode ? { code: solved.refusalCode } : {}),
        solveFrame: solved.solveFrame,
        solver: solved.solver,
        requestedPose: { positionM: pos3(pose.position), eulerDeg: deg3(pose.euler) },
        hint: solved.limitRejected > 0
          ? 'Nothing was created. Move the pose inside the joint limits; allowUnreachable cannot override a joint-limit refusal.'
          : 'Nothing was created — the waypoint and its joint angles are written together or not at all. '
          + 'Move the pose into the workspace, or pass allowUnreachable=true to store it WITHOUT angles '
          + '(it is then skipped by the replay and listed in the Problems panel).',
        problems: this.problemsFor(found.robotPath),
      });
    }

    const parent = ikPath.node;
    const leaf = uniqueChildName(parent, (name ?? '').trim() || nextTargetName(ikPath));
    const local = localPoseUnder(parent, pose.world);
    const spec: RuntimeNodeSpec = {
      parentPath: found.path, name: leaf,
      position: local.position, quaternion: local.quaternion, scale: local.scale,
      components: { IKTarget: { ...fields.fields, AxisPos: solved.angles ? [...solved.angles] : [],
        ...railFieldsFor(robot, solved, last) } },
    };
    const nodePath = `${found.path}/${leaf}`;

    // The creation op and the membership share the id stored on the macro line.
    const membership = [...prevRefs];
    membership.splice(at, 0, { type: 'ComponentReference', componentType: 'IKTarget', address: '#' + nodeId });
    const committed = await this.commit(route, 'Add IK waypoint', [
      { kind: 'addNode', nodePath, spec, nodeId },
      { kind: 'setField', nodePath: found.path, componentType: 'IKPath', fieldName: 'Path', value: membership, prev: prevRefs },
    ]);
    if ('error' in committed) return JSON.stringify({ error: committed.error, ...this.tierBlock() });

    const created = robotComponent(registry, '#' + nodeId, 'IKTarget');
    const live = created && ikPath.targets.includes(created) ? created : null;
    if (live) { syncLiveRail(robot, live, solved); this.reportTargetAngles(live, ikPath, nodePath); }

    return JSON.stringify({
      ok: live !== null,
      ...this.tierBlock(),
      path: nodePath,
      name: leaf,
      ikPath: found.path,
      robot: found.robotPath,
      created: true,
      ...(motionAuthorityOf(robot).owner === 'motion-group' ? { warnings: [MOTION_GROUP_POINT_EDIT_HINT] } : {}),
      pathPath: found.address, index: live ? ikPath.targets.indexOf(live) : -1,
      ...this.solveReport(solved),
      pose: { positionM: pos3(pose.position), eulerDeg: deg3(pose.euler) },
      axisPos: solved.angles ? solved.angles.map(deg2) : [],
      ...(solved.reachable ? {} : {
        warning: 'Stored WITHOUT joint angles because allowUnreachable was set: the replay skips this waypoint and '
          + 'the Problems panel lists it. It never carries angles from another pose.',
      }),
      ...(live ? {} : { warning: 'The waypoint node was created but the path does not list it — read web_query("ik.path.inspect", {pathPath}).' }),
      targetCount: ikPath.targets.length,
      persistence: committed.persistence,
      ...persistenceNote(committed.persistence),
      problems: this.problemsFor(nodePath),
      nextStep: 'web_query("ik.path.inspect", {pathPath:ikPath}) lists the order; ik.target.solve(path) drives the robot there '
        + 'and lists the alternative configurations.',
    });
  }

  /** Resolve both endpoints before requesting a document write. */
  async setGrip(targetPath: string, gripPath: string | null): Promise<string> {
    const registry = this.viewer?.registry;
    const found = gripInput(registry, targetPath, gripPath);
    if ('error' in found) return JSON.stringify({ ...found, ...this.tierBlock() });
    const { target, grip } = found;
    const route = await this.editRoute();
    if ('error' in route) return JSON.stringify({ error: route.error, ...this.tierBlock() });
    const raw = target.node.userData.realvirtual?.IKTarget ?? {};
    // An override is stored by the host. A transient edit without a writer
    // remains local to the target's occurrence.
    const occurrence = 'writer' in route ? '' : registry!.docOccurrenceOf(target.node);
    const address = grip && occurrence !== null ? relativeAddress(occurrence, grip.address) : null;
    if (grip && !address) return JSON.stringify({ error: 'The waypoint cannot address this Grip.' });
    const ref = address ? { type: 'ComponentReference', componentType: 'Grip', address } : null;
    const committed = await this.commit(route, 'Set waypoint grip', [{
      kind: 'setField', nodePath: found.path, componentType: 'IKTarget', fieldName: 'gripTarget',
      value: ref, prev: raw.gripTarget ?? null,
    }]);
    if ('error' in committed) return JSON.stringify({ error: committed.error, ...this.tierBlock() });
    // Refresh the live pointer after writing the reference.
    target.refreshGrip(registry!);
    return JSON.stringify({ ok: true, ...this.tierBlock(), path: found.path, gripTarget: ref,
      warnings: [
        ...(motionAuthorityOf(found.robot).owner === 'motion-group' ? [MOTION_GROUP_POINT_EDIT_HINT] : []),
        ...(!target.PickAndPlace ? ['PickAndPlace is false. Use ik.target.set with fieldsJson {"PickAndPlace":true,"Pick":true} to enable picking.'] : []),
      ], persistence: committed.persistence, ...persistenceNote(committed.persistence) });
  }

  /** Index addresses the raw reference list: unresolved entries have no runtime target index. */
  async removeTarget(targetPath?: string, pathPath?: string, index?: number, keepNode?: boolean, force?: boolean): Promise<string> {
    const byTarget = !!targetPath;
    if (byTarget ? index !== undefined || (keepNode === true && pathPath !== undefined) : !pathPath || index === undefined) {
      return JSON.stringify({ error: 'Choose exactly one form: {targetPath} or {pathPath, index} with a raw IKPath.Path index. Inspect the path and retry.', ...this.tierBlock() });
    }
    const registry = this.viewer?.registry;
    if (!registry) return JSON.stringify({ error: 'No model is loaded.' });
    const found = byTarget ? resolveRobotPoint(registry, targetPath!, pathPath) : resolveBoundPath(registry, pathPath);
    if ('error' in found) return JSON.stringify({ ...found, ...this.tierBlock() });
    const { ikPath } = found;
    const route = await this.editRoute();
    if ('error' in route) return JSON.stringify({ error: route.error, ...this.tierBlock() });
    const prevRefs = rawPathArray(ikPath.node);
    const target = 'target' in found ? found.target as import('../../core/engine/rv-ik-target').RVIKTarget : null;
    if (target && keepNode !== true) {
      const reason = ikPointDeleteRefusal(this.viewer!, { targetPath: found.path, pathPath: registry.getPathForNode(ikPath.node)!, force });
      if (reason) return JSON.stringify({ error: reason, ...this.tierBlock() });
    }
    const idx = target ? prevRefs.findIndex(ref => resolveIKPathTarget(registry, ikPath.node, ref)?.node === target.node) : index!;
    if (!Number.isInteger(idx) || idx < 0 || idx >= prevRefs.length) return JSON.stringify({
      error: `The raw index must lie in 0..${prevRefs.length - 1}. Inspect ik.path.inspect and retry with an existing reference.`, ...this.tierBlock(),
    });
    const nextRefs = target ? prevRefs.filter(ref => resolveIKPathTarget(registry, ikPath.node, ref)?.node !== target.node) : prevRefs.filter((_ref, i) => i !== idx);
    // Index-form deletes only the selected reference, even if it resolves to an authored node.
    const wasAdded = keepNode !== true && !!target && (target.node.userData['__rvAdded'] === true
      || ('writer' in route && route.writer.persistence === 'asset' && !refuseAddInPlacedContent(registry, registry.getPathForNode(target.node)!)));
    const ikPathPath = registry.getPathForNode(ikPath.node)!;
    const stored = await this.pathRefsForStoringDocument(route, ikPath.node, nextRefs);
    if ('error' in stored) return JSON.stringify({ error: stored.error, ...this.tierBlock() });
    const edits: IkEdit[] = [{ kind: 'setField', nodePath: ikPathPath, componentType: 'IKPath', fieldName: 'Path', value: stored.value, prev: prevRefs }];
    const nodeDeleted = !!target && keepNode !== true && (wasAdded || force === true);
    if (nodeDeleted && target) {
      if (!wasAdded && !isAuthoredRemovalEligible(target.node)) return JSON.stringify({
        error: 'This point has authored structure. Open the asset editor to delete the complete subtree.', ...this.tierBlock(),
      });
      try {
        const cleanup = pointDeleteOps(registry, [target.node], this.viewer!.currentModelRoot, { force, actingPath: ikPath.node });
        edits.splice(0, edits.length, ...cleanup);
      } catch (error) { return JSON.stringify({ error: error instanceof Error ? error.message : String(error), ...this.tierBlock() }); }
      edits.push({ kind: 'removeNode', nodePath: found.path, spec: specFromLiveNode(target.node, found.path), ...(!wasAdded ? { authored: true as const } : {}) });
    }
    const committed = await this.commit(route, 'Delete IK waypoint', edits);
    if ('error' in committed) return JSON.stringify({ error: committed.error, ...this.tierBlock() });
    ikPath.rebuildTargets(registry);
    if (target && keepNode !== true) clearIkTargetProblem(found.path);
    return JSON.stringify({ ok: true, ...this.tierBlock(), path: found.path, ikPath: ikPathPath,
      robot: found.robotPath, removedIndex: idx, nodeDeleted, targetCount: ikPath.targets.length,
      ...(keepNode === true ? { note: 'Only the path reference was removed; the scene point is retained.' } : nodeDeleted || !target ? {} : { note: 'The node came from the GLB, so only the path reference was removed. The node itself still exists and can be re-added with ik.target.add after a pose change, or deleted in the asset editor.' }),
      persistence: committed.persistence, ...persistenceNote(committed.persistence) });
  }

  async exportProgram(
    vendor: string, pathPath?: string, axisBased?: boolean, includeLinkedPaths?: boolean,
    download?: boolean, interfaceId?: string, source = 'path',
    vendorOptions: Partial<IkProgramExportArgs> = {},
  ): Promise<string> {
    if (needsTermsForAction() && !await requireTermsForAction('Export robot program')) return JSON.stringify({ error: TERMS_REFUSAL });
    const { exportRobotProgram } = await import('./rv-mcp-robot-program-export');
    return exportRobotProgram({
      getViewer: () => this.viewer, tierBlock: () => this.tierBlock(),
      findPath: path => resolveBoundPath(this.viewer?.registry, path), problemsFor: path => this.problemsFor(path),
    }, vendor, pathPath, axisBased, includeLinkedPaths, download, interfaceId, source, vendorOptions);
  }

  /** One row of a waypoint listing — pose, stored angles, and whether they reach it. */
  private targetRow(
    t: import('../../core/engine/rv-ik-target').RVIKTarget, index: number,
    robot: RVRobotIK, chain: JointChainParams | null,
  ): Record<string, unknown> {
    const registry = this.viewer?.registry;
    const world = t.node.matrixWorld.elements;
    const replayable = t.hasReplayAngles(robot.getAxisDrives().length);
    const reach = storedAnglesReach(robot, t, chain);
    return {
      index,
      name: t.node.name,
      path: registry?.getPathForNode(t.node) ?? null,
      opCreated: (t.node.userData as Record<string, unknown>)['__rvAdded'] === true,
      positionM: pos3([world[12], world[13], world[14]]),
      eulerDeg: deg3(eulerFromMatrix(t.node.matrixWorld)),
      axisPos: t.AxisPos.map(deg2),
      replayable,
      storedAnglesReach: reach,
      interpolation: t.InterpolationToTarget,
      speedToTarget: t.SpeedToTarget,
      linearSpeedToTarget: t.LinearSpeedToTarget,
      enableBlending: t.EnableBlending,
      blendRadius: t.BlendRadius,
      waitForSeconds: t.WaitForSeconds,
      setSignal: t.SetSignal,
      waitForSignal: t.WaitForSignal,
      pickAndPlace: t.PickAndPlace,
    };
  }

  async moveRobotTcp(args: MoveTcpArgs): Promise<Record<string, unknown>> {
    const hit = this.robot(args.path);
    if ('error' in hit) return { error: hit.error, ...this.tierBlock() };
    const gate = robotCommandRefusal('tcp-motion', this.viewer!, hit.robot);
    if (gate) return { error: gate, ...this.tierBlock() };
    if (this.viewer?.registry?.getAll<RVIKPath>('IKPath').some(p => p.instance.robot === hit.robot && p.instance.PathIsActive)) {
      return { kind: 'path-running', applied: false, error: 'A path of this robot is running. Stop it with ik.path.stop before moving the TCP.', ...this.tierBlock() };
    }
    return { ...moveTcp(hit.robot, args), ...this.tierBlock() };
  }

  queryCheckPath(pathPath?: string, sampling: PathCheckParams = {}, memo?: ReachProbeMemo): Record<string, unknown> {
    const hit = resolveBoundPath(this.viewer?.registry, pathPath);
    if ('error' in hit) return { error: hit.error, ...this.tierBlock() };
    return checkPathWithCollision(this.viewer, hit.ikPath, sampling,
      () => this.robots().filter(r => r.instance !== hit.ikPath.robot).map(r => r.instance.node), () => this.tierBlock(), memo);
  }

  /** Read one hypothetical pose without changing drives, collision state or solve claims. */
  queryCheckPose(args: { robotPath?: string; axes?: number[]; targetPath?: string } = {}): Record<string, unknown> {
    const start = performance.now();
    const hit = this.robot(args.robotPath);
    if ('error' in hit) return { error: hit.error, ...this.tierBlock() };
    return checkPoseOfRobot(this.viewer, hit.robot, args, start,
      () => this.robots().filter(r => r.instance !== hit.robot).map(r => r.instance.node), () => this.tierBlock());
  }

  /** Replay is transient: validate the scene route without opening an undo transaction. */
  async runOrStopPath(pathPath?: string, timeoutMs?: number, signal?: AbortSignal, stop = false): Promise<Record<string, unknown>> {
    const found = resolveBoundPath(this.viewer?.registry, pathPath);
    if ('error' in found) return { error: found.error, ...this.tierBlock() };
    const { ikPath } = found;
    if (stop) {
      const wasActive = ikPath.PathIsActive;
      ikPath.cancel();
      return { wasActive, ...this.tierBlock() };
    }
    const gate = robotCommandRefusal('path-run', this.viewer!);
    if (gate) return { error: gate, ...this.tierBlock() };
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 590_000)) return {
      error: 'timeoutMs must be greater than zero and at most 590000. Pass a valid wall-clock limit.', ...this.tierBlock(),
    };
    if (ikPath.PathIsActive) return {
      error: 'The path is already running. Stop it with ik.path.stop before starting another run.', kind: 'already-running', ...this.tierBlock(),
    };
    const viewer = this.viewer!;
    if (!viewer.currentModelRoot || !viewer.runtime.isAttached || viewer.isSimulationPaused) return {
      error: 'The simulation is not advancing. Use sim.playPause to resume the simulation before ik.path.run.', ...this.tierBlock(),
    };
    if (!ikPath.targets.length) return {
      error: 'The path has no targets. Add a waypoint with ik.target.add before running it.', ...this.tierBlock(),
    };
    if (!ikPath.axesAvailable) return {
      error: 'The path has no resolved axes. Use ik.robot.rigDiagnose and repair the rig before running it.', ...this.tierBlock(),
    };
    return { ...await runPath(viewer, ikPath, { timeoutMs, signal }), ...this.tierBlock() };
  }

  /** The robot's own path, so a recorded `ik.path.create` names it. */
  resolveImplicitRobot(want?: string): string | undefined {
    const hit = this.robot(want);
    if ('error' in hit) throw new Error(hit.error);
    return hit.address;
  }

  /** The current TCP pose of the path's robot as `[positionJson, rotationJson]`, or nulls. */
  resolveCurrentTcpPose(pathPath?: string): [string, string] | null {
    const found = resolveBoundPath(this.viewer?.registry, pathPath);
    if ('error' in found) return null;
    const anchor = this.currentToolWorld(found.robot);
    if (!anchor) return null;
    const p = new Vector3();
    const q = new Quaternion();
    const s = new Vector3();
    anchor.decompose(p, q, s);
    return [JSON.stringify([p.x, p.y, p.z]), JSON.stringify(eulerFromMatrix(anchor))];
  }

  /** The append index a recorded `ik.target.add` has to name explicitly. */
  resolveAppendIndex(pathPath?: string, index?: number): number | undefined {
    const found = resolveBoundPath(this.viewer?.registry, pathPath);
    return 'error' in found ? undefined : clampIndex(index, rawPathArray(found.ikPath.node).length);
  }

  /** The waypoint name `ik.target.add` would pick — explicit, so a replay names it too. */
  resolveTargetName(pathPath?: string): string | undefined {
    const found = resolveBoundPath(this.viewer?.registry, pathPath);
    return 'error' in found ? undefined : nextTargetName(found.ikPath);
  }

  private currentToolWorld(robot: RVRobotIK): Matrix4 | null {
    return currentRobotToolWorld(robot);
  }
}

function gripInput(registry: NodeRegistry | null | undefined, targetPath: string, gripPath: string | null) {
  const point = resolveRobotPoint(registry, targetPath);
  if ('error' in point) return point;
  if (gripPath === null) return { ...point, grip: null };
  const root = registry!.enclosingScope(point.node).root;
  const grip = robotInput(registry, gripPath, 'Grip', node => {
    for (let n: Object3D | null = node; n; n = n.parent) if (n === root) return true;
    return false;
  });
  return 'error' in grip ? grip : { ...point, grip };
}

/** A child name that is free under `parent` — `Target_3`, `Target_3_2`, … */
function uniqueChildName(parent: Object3D, wanted: string): string {
  const taken = new Set(parent.children.map((c) => c.name));
  if (!taken.has(wanted)) return wanted;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${wanted}_${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${wanted}_${Date.now().toString(36)}`;
}

/** The next waypoint name of a path: `Target_1`, `Target_2`, … in path order. */
function nextTargetName(ikPath: RVIKPath): string {
  return `Target_${ikPath.targets.length + 1}`;
}

/** An insert position clamped into `0..length`; a missing index appends. */
function clampIndex(index: number | undefined, length: number): number {
  if (index === undefined) return length;
  const i = Math.trunc(Number(index));
  if (!Number.isFinite(i)) return length;
  return Math.max(0, Math.min(i, length));
}


/** A removable node's spec, so undo can re-create it (the gizmo's `specFromNode`). */
/** Reconstruct a RuntimeNodeSpec from a live op-created node (for removeNode undo).
 * Also covers an authored point leaf, whose full component payload includes its ST binding. */
function specFromLiveNode(node: Object3D, nodePath: string): RuntimeNodeSpec {
  const components = JSON.parse(JSON.stringify((node.userData?.realvirtual ?? {}) as Record<string, unknown>)) as Record<string, Record<string, unknown>>;
  delete (components as Record<string, unknown>)['__rvAdded'];
  return {
    parentPath: nodePath.includes('/') ? nodePath.slice(0, nodePath.lastIndexOf('/')) : '',
    name: node.name,
    position: [node.position.x, node.position.y, node.position.z],
    quaternion: [node.quaternion.x, node.quaternion.y, node.quaternion.z, node.quaternion.w],
    scale: [node.scale.x, node.scale.y, node.scale.z],
    components,
  };
}

// ─── The `ik.*` commands (plan-773 Phase 3 Nachtrag 2026-10-23,
//     plus `ik.program.export` from Phase 5, 2026-10-24) ─────────────────

/**
 * Eight commands, eight bound tools — one vocabulary for robot programs.
 *
 * Phase 3 first put the authoring tools on the plan-499 §9.2 allow-list, with
 * the reason that an `ik.*` command would have "no second caller and no button
 * to glow". That weighed two of the three things a binding buys and missed the
 * third: a bound tool is NOT listed separately in `tools/list` (it answers as
 * `alias (web_execute)`), so the surface an agent has to read SHRINKS instead
 * of growing by seven, and every model change stays reachable through the ONE
 * command vocabulary (`web_commands` / `web_execute` / `web_batch`). The
 * allow-list is meant to shrink with every migration; growing it by seven was
 * the wrong direction, and these seven are ordinary document writes.
 *
 * Phase 5 added an eighth, `ik.program.export`, and it is the first binding
 * here that is NOT a write: it exists because the export has a real second
 * caller (the Export button on the IKPath inspector) and because one shared
 * implementation is the only way the licence gate, the F21 check and the E9
 * refusals cannot be reached by one caller and skipped by the other.
 *
 * ## Why the implementations are the tool routines
 *
 * Unlike `mechanism-command-descriptors`, there is no private half to load
 * lazily: the IK authoring routines are in this open file, so the descriptors
 * carry them as `eagerImpl` — the shape `signal.bind` / `signal.unbind` use.
 * `run()` goes through {@link valueOrThrowToolJson}, which turns the routines'
 * `{error, …}` answer into a `CommandError` so the bound tool serialises it
 * back to exactly the same JSON a direct call produced. Nothing about the
 * answers changes, in either direction.
 *
 * ## Macros and document scope
 *
 * Each write has resolveArgs to freeze selection, pose, rail seed and insertion
 * defaults. The active document owns both the undo step and the macro line:
 * AssetDocument in the editor, SceneStore in the planner. scope:'none' keeps
 * both document roles reachable; editRoute captures the actual write target.
 */


// `railFrozen` is a RESOLVED-ONLY argument (rule 6): `resolveArgs` writes it into the recorded line of a robot with an
// external axis, the replay reads it back; it is not a wire parameter and not in the argsSchema.
interface IkTargetAddArgs {
  readonly frozenAngles?: number[];
  /** Resolved only. Later macro steps address the point created by this step. */
  readonly nodeId?: string;
  readonly pathPath?: string; readonly positionJson?: string; readonly rotationJson?: string;
  readonly index?: number; readonly name?: string; readonly fieldsJson?: string;
  readonly allowUnreachable?: boolean; readonly railFrozen?: RailFrozen;
}
interface IkRobotRigArgs {
  readonly homeJoints?: number[] | null;
  readonly path: string; readonly wristType?: string; readonly elbowInUnityX?: boolean;
}

/** A trimmed string, or undefined — what an omitted optional wire value means. */
const ikStr = (v: unknown): string | undefined => {
  const t = typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v);
  return t === '' ? undefined : t;
};

/** A finite number, or undefined. */
const ikNum = (v: unknown): number | undefined => {
  const n = Number(v);
  return v === undefined || v === null || v === '' || !Number.isFinite(n) ? undefined : n;
};

const ikToolsByViewer = new WeakMap<RVViewer, McpRobotTools>();
const ikTools = (ctx: { viewer: RVViewer }): McpRobotTools => {
  if (!ctx.viewer) return new McpRobotTools(() => ctx.viewer, { registerCommands: false });
  let tools = ikToolsByViewer.get(ctx.viewer);
  if (!tools) {
    const viewer = ctx.viewer;
    tools = new McpRobotTools(() => viewer, { registerCommands: false });
    ikToolsByViewer.set(viewer, tools);
  }
  return tools;
};

/** A domain refusal is a registry refusal too, so every view receives its own reason. */
function ikCreateValue(json: string): Record<string, unknown> {
  const value = valueOrThrowToolJson(json);
  if (value.ok === false) {
    throw new CommandError(String(value.refusal ?? value.hint ?? 'The robot command was refused'), value);
  }
  return value;
}

export const collisionCheckPose: CommandImpl<{ robotPath?: string; axes?: number[]; targetPath?: string }, Record<string, unknown>> = {
  enabled(ctx, args) {
    const robot = robotInput(ctx.viewer.registry, args?.robotPath, 'RobotIK', undefined, true);
    return 'error' in robot || args?.targetPath === undefined ? inputRefusal(robot)
      : inputRefusal(robotInput(ctx.viewer.registry, args.targetPath));
  },
  run: (ctx, args) => valueOrThrowToolJson(JSON.stringify(ikTools(ctx).queryCheckPose(args))),
};

const ikTargetAdd: CommandImpl<IkTargetAddArgs, Record<string, unknown>> = {
  enabled: (ctx, a) => {
    const reason = ikTools(ctx).addNodeRefusal('path', a?.pathPath);
    return reason ? { reason } : true;
  },
  recordedArgs: recordedPointArgs,
  run: async (ctx, a) => ikCreateValue(await ikTools(ctx).addTarget(
    a?.pathPath, a?.positionJson, a?.rotationJson, a?.index, a?.name, a?.fieldsJson, a?.allowUnreachable, a?.railFrozen, a?.nodeId, a?.frozenAngles,
  )),
  resolveArgs: (ctx, a) => {
    if (a?.railFrozen != null && !isRailFrozen(a.railFrozen)) throw new Error('invalid-rail-frozen: Invalid frozen rail data.');
    const t = ikTools(ctx);
    const pathPath = t.resolveImplicitPath(a?.pathPath);
    // The default pose is the robot's CURRENT TCP — frozen here, because on a
    // replay the robot stands somewhere else.
    const pose = a?.positionJson === undefined || a?.rotationJson === undefined
      ? t.resolveCurrentTcpPose(pathPath) : null;
    const positionJson = a?.positionJson ?? pose?.[0];
    const rotationJson = a?.rotationJson ?? pose?.[1];
    const fieldsJson = t.resolveRailFields(pathPath, ikStr(a?.fieldsJson), a?.index);
    const railFrozen = isRailFrozen(a?.railFrozen) ? a.railFrozen : t.resolveRailFrozenAdd(pathPath, positionJson, rotationJson, fieldsJson, a?.index);
    return {
      pathPath, nodeId: a?.nodeId ?? newNodeId(),
      positionJson,
      rotationJson,
      index: t.resolveAppendIndex(pathPath, ikNum(a?.index)),
      name: ikStr(a?.name) ?? t.resolveTargetName(pathPath),
      fieldsJson,
      allowUnreachable: a?.allowUnreachable === true,
      ...(railFrozen ? { railFrozen } : {}),
    };
  },
};

const ikTargetSetGrip: CommandImpl<{ targetPath: string; gripPath: string | null }, Record<string, unknown>> = {
  enabled(ctx, a) {
    const result = gripInput(ctx.viewer.registry, a?.targetPath, a?.gripPath);
    return inputRefusal(result);
  },
  run: async (ctx, a) => valueOrThrowToolJson(await ikTools(ctx).setGrip(a.targetPath, a.gripPath)),
  resolveArgs(ctx, a) {
    const found = gripInput(ctx.viewer.registry, a?.targetPath, a?.gripPath);
    if ('error' in found) throw new CommandError(found.error, { code: found.code, candidates: found.candidates }, 'disabled');
    return { targetPath: found.address, gripPath: found.grip?.address ?? null };
  },
};

const ikRobotRig: CommandImpl<IkRobotRigArgs, Record<string, unknown>> = {
  enabled: (ctx, a) => inputRefusal(robotInput(ctx.viewer.registry, a?.path)),
  run: async (ctx, a) => ikCreateValue(
    await ikTools(ctx).rigRobot(a.path, a?.wristType, a?.elbowInUnityX, a?.homeJoints),
  ),
  recordedArgs: (stored, value) => ({ ...stored, homeJoints: value.homeJoints ?? null }),
  // The wrist type and the elbow sign are MEASURED when they are omitted, and
  // the measurement is what the answer reports — so a recorded line keeps the
  // omission rather than freezing one scene's verdict onto another robot.
  resolveArgs: (ctx, a) => ({
    path: robotAddress(ctx.viewer.registry, a?.path),
    wristType: ikStr(a?.wristType),
    ...(a?.elbowInUnityX === undefined ? {} : { elbowInUnityX: a.elbowInUnityX === true }),
  }),
};

/**
 * plan-773 Phase 5 (F18/F19). The ONE difference to the seven above: it is
 * `readOnly` and therefore not `macro` — see {@link IK_PROGRAM_EXPORT_COMMAND}.
 *
 * `resolveArgs` makes "the only path" and the two defaults explicit, for the
 * same reason the authoring commands do: a recorded or replayed line must not
 * change meaning because a second path was loaded in the meantime.
 */
const ikProgramExport: CommandImpl<IkProgramExportArgs, Record<string, unknown>> = {
  enabled: (ctx, a) => (ikStr(a?.vendor) ? (ctx.viewer?.registry
    ? inputRefusal(resolveBoundPath(ctx.viewer.registry, a?.pathPath)) : true) : { reason: 'vendor is required (abb-rapid | sew-srlprg | ur-script | kuka-krl | wandelbots-nova | fanuc-ls; Private vendors must be enabled)' }),
  run: async (ctx, a) => valueOrThrowToolJson(await ikTools(ctx).exportProgram(
    a.vendor, a?.pathPath, a?.axisBased, a?.includeLinkedPaths, a?.download,
    a?.interface, a?.source, a,
  )),
  resolveArgs: (ctx, a) => ({
    vendor: ikStr(a?.vendor) ?? '',
    // Export options can be resolved without IK or a viewer (e.g. a registered program source).
    pathPath: ctx.viewer?.registry ? ikTools(ctx).resolveImplicitPath(a?.pathPath) : ikStr(a?.pathPath),
    axisBased: a?.axisBased !== false,
    includeLinkedPaths: a?.includeLinkedPaths === true,
    download: a?.download === true,
    ...(ikStr(a?.interface) === undefined ? {} : { interface: ikStr(a.interface) }),
    ...(ikStr(a?.source) === undefined ? {} : { source: ikStr(a.source) }),
    ...Object.fromEntries(['frameMode', 'jointSpeedAt100', 'jointAccel', 'linSpeed', 'linAccel', 'blendClamp',
      'toolId', 'baseId', 'emitHomeAtStart', 'uFrame', 'uTool', 'snapToPredefined',
      'kinematicNumber', 'motionSet', 'realVarBaseIndex', 'coordinateSystem']
      .filter(key => a?.[key as keyof IkProgramExportArgs] !== undefined).map(key => [key, a[key as keyof IkProgramExportArgs]])),
  }),
};

interface IkSpec {
  readonly id: string;
  readonly label: string;
  /** Omitted for a read-only command — there is nothing to undo. */
  readonly undoLabel?: string;
  /** Default false (a write). True only for `ik.program.export` (plan-773 F18). */
  readonly readOnly?: boolean;
  readonly argsSchema: Readonly<Record<string, CommandArgType>>;
  readonly toolClass?: CommandDescriptor['toolClass'];
  readonly timeoutMs?: number;
  readonly cancellable?: boolean;
  /** Transient simulation commands must not be recorded as document writes. */
  readonly macro?: boolean;
  readonly mcp?: CommandMcpMirror;
  readonly impl: CommandImpl<never, Record<string, unknown>>;
}

type IkParam = CommandMcpMirror['params'][number];
const ikReq = (name: string, type = 'string'): IkParam => ({ name, type, required: true });
const ikOpt = (name: string, type = 'string'): IkParam => ({ name, type, required: false });

/** The specs — `argsSchema` IS the wire shape (the parity gate compares them). */
const IK_SPECS: readonly IkSpec[] = [
  selectTcpSpec(ikTools),
  {
    id: 'ik.robot.moveTcp', label: 'Move robot TCP', toolClass: 'sim', macro: false,
    argsSchema: { path: 'string', positionJson: 'string', rotationJson: 'string', deltaJson: 'string', frame: 'string', solutionIndex: 'number', externalAxisMode: 'string', externalAxisPos: 'number' },
    impl: {
      enabled: (ctx: CommandContext, a: MoveTcpArgs) => inputRefusal(robotInput(ctx.viewer.registry, a?.path, 'RobotIK', undefined, true)),
      run: async (ctx: CommandContext, a: MoveTcpArgs) => valueOrThrowToolJson(JSON.stringify(await ikTools(ctx).moveRobotTcp(a))),
      resolveArgs: (ctx: CommandContext, a: MoveTcpArgs) => ({ ...a, path: ikTools(ctx).resolveImplicitRobot(a?.path) }),
    } as unknown as CommandImpl<never, Record<string, unknown>>,
  },
  {
    id: 'ik.path.stop', label: 'Stop IK path', toolClass: 'sim', macro: false,
    argsSchema: { pathPath: 'string' },
    impl: {
      enabled: (ctx: CommandContext, a: { pathPath?: string }) => inputRefusal(resolveBoundPath(ctx.viewer.registry, a?.pathPath)),
      run: async (ctx: CommandContext, a: { pathPath?: string }) => {
        const value = await ikTools(ctx).runOrStopPath(a?.pathPath, undefined, ctx.signal, true);
        return 'finished' in value ? value : valueOrThrowToolJson(JSON.stringify(value));
      },
      resolveArgs: (ctx: CommandContext, a: { pathPath?: string }) => ({ pathPath: ikTools(ctx).resolveImplicitPath(a?.pathPath) }),
    } as unknown as CommandImpl<never, Record<string, unknown>>,
  },
  {
    id: IK_TARGET_SET_GRIP_COMMAND, label: 'Set waypoint grip', undoLabel: 'Set waypoint grip',
    argsSchema: { targetPath: 'string', gripPath: 'string' },
    impl: ikTargetSetGrip as unknown as CommandImpl<never, Record<string, unknown>>,
  },
  {
    id: IK_PROGRAM_EXPORT_COMMAND, label: 'Export robot program', readOnly: true,
    argsSchema: {
      vendor: 'string', pathPath: 'string', axisBased: 'boolean',
      includeLinkedPaths: 'boolean', download: 'boolean',
      interface: 'string', source: 'string',
      frameMode: 'string', jointSpeedAt100: 'number', jointAccel: 'number', linSpeed: 'number', linAccel: 'number', blendClamp: 'number',
      toolId: 'number', baseId: 'number', emitHomeAtStart: 'boolean', uFrame: 'number', uTool: 'number',
      snapToPredefined: 'boolean', kinematicNumber: 'number', motionSet: 'number', realVarBaseIndex: 'number', coordinateSystem: 'string',
    },
    mcp: {
      tool: 'web_robot_program_export',
      params: [
        ikReq('vendor'), ikOpt('pathPath'), ikOpt('axisBased', 'boolean'),
        ikOpt('includeLinkedPaths', 'boolean'), ikOpt('download', 'boolean'),
        ikOpt('interface'), ikOpt('source'),
        ikOpt('frameMode'), ikOpt('jointSpeedAt100', 'number'), ikOpt('jointAccel', 'number'),
        ikOpt('linSpeed', 'number'), ikOpt('linAccel', 'number'), ikOpt('blendClamp', 'number'),
        ikOpt('toolId', 'integer'), ikOpt('baseId', 'integer'), ikOpt('emitHomeAtStart', 'boolean'),
        ikOpt('uFrame', 'integer'), ikOpt('uTool', 'integer'), ikOpt('snapToPredefined', 'boolean'),
        ikOpt('kinematicNumber', 'integer'), ikOpt('motionSet', 'integer'), ikOpt('realVarBaseIndex', 'integer'), ikOpt('coordinateSystem'),
      ],
    },
    impl: ikProgramExport as unknown as CommandImpl<never, Record<string, unknown>>,
  },
];

/** Implementations shared by the lazy Create-via descriptors and the MCP catalogue. */
export function ikCreateViaImplementation(id: string): CommandImpl<never, unknown> {
  const impl = id === IK_ROBOT_RIG_COMMAND ? ikRobotRig : id === IK_PATH_CREATE_COMMAND ? ikPathCreate
    : id === IK_TARGET_ADD_COMMAND ? ikTargetAdd : null;
  if (!impl) throw new Error(`Unknown Create-via command: ${id}`);
  return impl as CommandImpl<never, unknown>;
}

/** Build the descriptors (testable seam: no registry side effect). */
export function createIkCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  return [...componentCreateViaDescriptors().map(descriptor => ({ ...descriptor, eagerImpl: ikCreateViaImplementation(descriptor.id) })), ...robotQuickDescriptors(), ...robotPathCommandDescriptors().map(descriptor => {
    const impl = descriptor.id === IK_TARGET_SET_COMMAND ? ikTargetSet : descriptor.id === IK_TARGET_REORDER_COMMAND ? ikTargetReorder : descriptor.id === IK_TARGET_SOLVE_COMMAND ? ikTargetSolve : undefined;
    return impl ? { ...descriptor, eagerImpl: impl as CommandImpl<never, unknown> } : descriptor;
  }), robotStopDescriptor() as unknown as CommandDescriptor<never, unknown>, robotHomeJointsDescriptor() as unknown as CommandDescriptor<never, unknown>, robotSelectFirstProblemDescriptor() as unknown as CommandDescriptor<never, unknown>, robotReachCheckDescriptor() as unknown as CommandDescriptor<never, unknown>, ...createIkQueryDescriptors().map(withExternalAxisState), ...createExternalAxisCommandDescriptors(), ...IK_SPECS.map((sp): CommandDescriptor<never, unknown> => ({
    id: sp.id,
    label: sp.label,
    ...(sp.undoLabel === undefined ? {} : { undoLabel: sp.undoLabel }),
    readOnly: sp.readOnly === true,
    // `macro` is the registry's "this call changed the document" flag and
    // REQUIRES readOnly: false. The export changes nothing, so it carries none.
    macro: sp.macro ?? sp.readOnly !== true,
    ...(sp.toolClass === undefined ? {} : { toolClass: sp.toolClass }),
    ...(sp.timeoutMs === undefined ? {} : { timeoutMs: sp.timeoutMs }),
    ...(sp.cancellable === undefined ? {} : { cancellable: sp.cancellable }),
    scope: 'none',
    available: true,
    ...(sp.id === SELECT_TCP_COMMAND ? { availableNow: namedTcpsReleased } : {}),
    unavailableReason: 'Not available',
    ...(sp.mcp === undefined ? {} : { mcp: sp.mcp }),
    argsSchema: sp.argsSchema,
    eagerImpl: sp.impl,
    impl: () => Promise.resolve(sp.impl),
  } as unknown as CommandDescriptor<never, unknown>))];
}

/** Read-only queries preserve error objects as values, without the write-path error conversion. */
function createIkQueryDescriptors(): CommandDescriptor<never, unknown>[] {
  return [
    {
      id: 'ik.robot.list', label: 'ik.robot.list', readOnly: true, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: {},
      impl: async () => {
        const impl: CommandImpl<{}, unknown> = {
          enabled: () => true,
          run: async (ctx) => JSON.parse(await ikTools(ctx).queryList()),
        };
        return impl;
      },
    },
    {
      id: 'ik.robot.chain', label: 'ik.robot.chain', readOnly: true, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: { path: 'string' },
      impl: async () => {
        const impl: CommandImpl<{ path?: string }, unknown> = {
          enabled: (ctx, a) => inputRefusal(robotInput(ctx.viewer.registry, a?.path, 'RobotIK', undefined, true)),
          run: async (ctx, a) => JSON.parse(await ikTools(ctx).queryGetChain(a?.path)),
        };
        return impl;
      },
    },
    {
      id: 'ik.robot.state', label: 'Robot state', readOnly: true, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: { path: 'string' },
      impl: async () => {
        const impl: CommandImpl<{ path?: string }, unknown> = {
          enabled: (ctx, a) => inputRefusal(robotInput(ctx.viewer.registry, a?.path, 'RobotIK', undefined, true)),
          run: async (ctx, a) => JSON.parse(await ikTools(ctx).queryGetState(a?.path)),
        };
        return impl;
      },
    },
    {
      id: 'ik.robot.verifyFk', label: 'ik.robot.verifyFk', readOnly: true, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: { path: 'string', targetPath: 'string', anglesJson: 'string' },
      impl: async () => {
        const impl: CommandImpl<{ path?: string; targetPath?: string; anglesJson?: string }, unknown> = {
          enabled(ctx, a) {
            const registry = ctx.viewer.registry;
            const robot = robotInput(registry, a?.path, 'RobotIK', undefined, true);
            return 'error' in robot || a?.targetPath === undefined ? inputRefusal(robot)
              : inputRefusal(resolveRobotPoint(registry, a.targetPath, undefined, registry!.componentOn<RVRobotIK>(robot.node, 'RobotIK')!));
          },
          run: async (ctx, a) => JSON.parse(await ikTools(ctx).queryVerifyFk(a?.path, a?.targetPath, a?.anglesJson)),
        };
        return impl;
      },
    },
    {
      id: 'ik.robot.rigDiagnose', label: 'ik.robot.rigDiagnose', readOnly: true, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: { path: 'string' },
      impl: async () => {
        const impl: CommandImpl<{ path: string }, unknown> = {
          enabled: (ctx, a) => inputRefusal(robotInput(ctx.viewer.registry, a?.path)),
          run: async (ctx, a) => JSON.parse(await ikTools(ctx).queryRigDiagnose(a?.path)),
        };
        return impl;
      },
    },
    {
      id: 'ik.path.inspect', label: 'ik.path.inspect', readOnly: true, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: { pathPath: 'string' },
      impl: async () => {
        const impl: CommandImpl<{ pathPath?: string }, unknown> = {
          enabled: (ctx, a) => inputRefusal(resolveBoundPath(ctx.viewer.registry, a?.pathPath)),
          run: async (ctx, a) => JSON.parse(await ikTools(ctx).queryPathInspect(a?.pathPath)),
        };
        return impl;
      },
    },
  ] as CommandDescriptor<never, unknown>[];
}

/** Fill missing `ik.*` commands without replacing feature descriptors or their loaded implementations. */
export function ensureIkCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  for (const d of createIkCommandDescriptors()) {
    if (!registry.get(d.id)) registry.register(d);
  }
}
