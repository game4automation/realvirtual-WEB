// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { robotsForIKSelection, type RVIKPath } from '../engine/rv-ik-path';
import { MOTION_GROUP_POINT_EDIT_HINT } from '../engine/rv-robot-tools-types';
import { motionAuthorityOf } from '../engine/rv-robot-motion-authority';
import { sharedPointMove, sharedPointMoveHint } from './robot-point-transform-participant';
import type { Object3D } from 'three';
import { reserveNodeId } from './node-identity-reserve';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { pointCommandRefusal } from './robot-point-refusal';
import { inspectPointSolutions, pointSolutionRefusal, pointSolveContext } from './robot-point-solution-authority';
import { boundPathAddress, resolveBoundPath, resolveRobotPoint } from './robot-path-command-resolution';
import { robotCommandRefusal } from './robot-command-gates';
import { robotDocumentWriter, type RobotDocumentWriter } from './robot-document-writer';
import { getActivePersistenceTarget } from './rv-edit-target';
import { refuseAddInPlacedContent } from '../engine/rv-placed-content';
import { removeAuthoredSubtree, type RuntimeNodeSpec } from '../engine/rv-scene-loader';
import { getProblems, IK_PROBLEM_CODES } from './problems-store';
import { ikSolverRegistry, isSerialChain, targetPoseInBase } from '../engine/rv-ik-solver';
import { solvePoint, pointOccurrence, replayPoint, recordedPointArgs, frozenConfigurationRefusal, linRefusal, configurationArgument, type PointOutcome } from './robot-point-policy';
import type { ArmConfiguration } from '../engine/rv-ik-configured-solution';
import { applyAnglesToDrives, reportTargetReplayAngles, writeLiveAxisPos, type IkSolveOutcome } from '../engine/rv-ik-authoring';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { chainFk, orientationErrorDeg, positionErrorMm, type Quat, type Vec3 } from '../engine/rv-robot-fk';
import { buildWorldPose, parseTargetFields } from './robot-point-pose';
import { defaultRail, freezeRailSolve, frozenSolveOpts, isRailFrozen, keepFrozenMode, previewRail, replayFrozenRail, railStoresField, railEdits, railReport, railRequest, railSolveOpts, syncLiveRail, type RailFrozen } from './robot-point-external';
import { makeSceneComposite, type RvScenePrimitiveOp } from '../ops/rv-unified-ops';
import { getSceneStore } from './scene/scene-store-singleton';
import type { CommandImpl } from './rv-command-registry';
import { valueOrThrowToolJson } from './rv-command-context';

/** The codes this family reports back to the caller — the panel's own entries (plan-772). */
const ROBOT_PROBLEM_CODES: ReadonlyMap<string, keyof typeof IK_PROBLEM_CODES> = new Map(
  Object.entries(IK_PROBLEM_CODES).map(([key, code]) => [code, key as keyof typeof IK_PROBLEM_CODES]),
);

/** Shared point authoring; loaded on command demand, never through an eager refusal leaf. */
export class RobotPointCommandTools {
  constructor(private readonly getViewer: () => RVViewer | undefined) {}
  protected get viewer(): RVViewer | undefined { return this.getViewer(); }

  // ─── shared helpers ────────────────────────────────────────────────────

  /** The tier block every answer carries — stated, so nothing degrades in silence. */
  protected tierBlock(): { tier: string; maxLiveSolvingRobots: number; canSolveCobot: boolean; canSolveChain: boolean } {
    return {
      tier: ikSolverRegistry.tier,
      maxLiveSolvingRobots: ikSolverRegistry.maxRobots,
      canSolveCobot: ikSolverRegistry.canSolveCobot,
      canSolveChain: ikSolverRegistry.canSolveChain,
    };
  }

  /** Problems the robotics diagnosis reported for `nodePath` — code + detail, as the panel has them. */
  protected problemsFor(nodePath: string): Array<{ code: string; severity: string; detail: string }> {
    return getProblems()
      .filter((p) => ROBOT_PROBLEM_CODES.has(p.code) && p.nodePath === nodePath)
      .map((p) => ({ code: IK_PROBLEM_CODES[ROBOT_PROBLEM_CODES.get(p.code)!], severity: p.severity, detail: p.detail }));
  }

  /** Every `RobotIK` in the loaded model with its registry path. */
  protected robots(): Array<{ path: string; instance: RVRobotIK }> {
    return this.viewer?.registry?.getAll<RVRobotIK>('RobotIK') ?? [];
  }

  /** The frozen rail of a recorded `ik.target.set` (undefined when nothing is solved or there is no external axis). */
  resolveRailFrozenSet(targetPath: string, positionJson: string | undefined, rotationJson: string | undefined, fieldsJson: string | undefined, pathPath?: string): RailFrozen | undefined {
    const found = resolveRobotPoint(this.viewer?.registry, targetPath, pathPath);
    if ('error' in found) return undefined;
    const { target, robot } = found;
    const fields = parseTargetFields(fieldsJson);
    if ('error' in fields || !externalAxisOf(robot)) return undefined;
    const asked = railRequest(robot, fields.fields);
    if (positionJson === undefined && rotationJson === undefined && asked.mode === undefined && asked.mm === undefined) return undefined;
    robot.node.updateWorldMatrix(true, false);
    const pose = buildWorldPose(target.node.matrixWorld, positionJson, rotationJson);
    if ('error' in pose) return undefined;
    const { seed, reference } = pointSolveContext(robot, target, found.ikPath);
    return freezeRailSolve(robot, pose.world, seed, undefined, asked.mode ?? target.ExternalAxisMode, asked.mm ?? target.ExternalAxisPos, reference.kind) ?? undefined;
  }

  /** The frozen rail of a recorded `ik.target.solve`. */
  resolveRailFrozenSolve(targetPath: string, solutionIndex: number | undefined, pathPath?: string): RailFrozen | undefined {
    const found = resolveRobotPoint(this.viewer?.registry, targetPath, pathPath);
    if ('error' in found || !externalAxisOf(found.robot)) return undefined;
    const { target, robot } = found;
    robot.node.updateWorldMatrix(true, false);
    const { seed, reference } = pointSolveContext(robot, target, found.ikPath);
    const want = solutionIndex === undefined ? undefined : Math.trunc(Number(solutionIndex));
    // An absolute configuration index names the list at the stored rail value, as in the stepper.
    // Preserve the authored Auto mode in the macro while freezing that value for replay.
    if (want !== undefined) return { reference: [...seed], startMm: target.ExternalAxisPos, mm: target.ExternalAxisPos, mode: target.ExternalAxisMode };
    return freezeRailSolve(robot, target.node.matrixWorld, seed, want, target.ExternalAxisMode, target.ExternalAxisPos, reference.kind) ?? undefined;
  }

  /** The waypoint edit itself — the body of `ik.target.set`. JSON, `{error}` on refusal. */
  async setTarget(
    targetPath: string, positionJson?: string, rotationJson?: string,
    fieldsJson?: string, allowUnreachable?: boolean, railFrozenArg?: unknown, storeUnreachablePose = false,
    pathPath?: string, frozenAngles?: number[],
  ): Promise<string> {
    const found = resolveRobotPoint(this.viewer?.registry, targetPath, pathPath);
    if ('error' in found) return JSON.stringify({ error: found.error, ...this.tierBlock() });
    const { target, ikPath, robot } = found;
    const refusal = this.viewer && pointCommandRefusal(this.viewer, { targetPath: found.path, pathPath: found.ikPathPath, need: 'edit' });
    if (refusal) return JSON.stringify({ error: refusal });
    const registry = this.viewer?.registry;
    if (!registry) return JSON.stringify({ error: 'No model is loaded.' });

    const route = await this.editRoute();
    if ('error' in route) return JSON.stringify({ error: route.error, ...this.tierBlock() });

    const fields = parseTargetFields(fieldsJson);
    if ('error' in fields) return JSON.stringify({ error: fields.error, ...this.tierBlock() });
    const movesPose = positionJson !== undefined || rotationJson !== undefined;
    const railAsked = railRequest(robot, fields.fields), resolves = movesPose || railAsked.mode !== undefined || railAsked.mm !== undefined; // a requested rail choice is part of the ONE solve
    if (!movesPose && Object.keys(fields.fields).length === 0) {
      return JSON.stringify({
        error: 'Nothing to change: pass positionJson, rotationJson or fieldsJson.',
        ...this.tierBlock(),
      });
    }

    robot.node.updateWorldMatrix(true, false);
    const pose = buildWorldPose(target.node.matrixWorld, positionJson, rotationJson);
    if ('error' in pose) return JSON.stringify({ error: pose.error, ...this.tierBlock() });

    // The seed is the waypoint's OWN stored configuration when it has one, so a
    // small move keeps the branch the replay already drives.
    if (railFrozenArg != null && !isRailFrozen(railFrozenArg)) return JSON.stringify({ ok: false, code: 'invalid-rail-frozen', error: 'Invalid frozen rail data.' });
    const frozen = isRailFrozen(railFrozenArg) && (railFrozenArg.angles !== undefined || externalAxisOf(robot)) ? railFrozenArg : undefined;
    const context = pointSolveContext(robot, target, ikPath);
    const ref = frozen ? { ...context.reference, seed: frozen.reference } : context.reference;
    const solved = !resolves ? null : frozenAngles !== undefined ? replayPoint(robot, pose.world, frozenAngles, frozen?.mm ?? undefined)
      : frozen?.angles ? replayFrozenRail(robot, pose.world, frozen)
      : solvePoint(robot, pose.world, ref, undefined, { ...(frozen ? frozenSolveOpts(frozen) : railSolveOpts(robot, target, railAsked)),
        claim: context.claim });
    if (solved && frozen) keepFrozenMode(solved, frozen);

    if (solved && !solved.reachable && (allowUnreachable !== true || (solved.limitRejected > 0 && !storeUnreachablePose) || solved.refusalCode === 'frozen-angles-mismatch')) {
      return JSON.stringify({
        ok: false,
        ...this.tierBlock(),
        path: found.path,
        reachable: false,
        changed: false,
        ...railReport(solved),
        refusal: solved.refusal,
        ...(solved.refusalCode === 'frozen-angles-mismatch' ? { error: `frozen-angles-mismatch: ${solved.refusal}` } : {}),
        ...(solved.refusalCode ? { code: solved.refusalCode } : {}),
        solveFrame: solved.solveFrame,
        solver: solved.solver,
        requestedPose: { positionM: pos3(pose.position), eulerDeg: deg3(pose.euler) },
        currentAxisPos: target.AxisPos.map(deg2),
        hint: solved.limitRejected > 0
          // Frozen public answer (plan-2555 phase0 golden): storeUnreachablePose is documented in the descriptor and doc-ai-integration.md.
          ? 'Nothing was written. Move the pose inside the joint limits; allowUnreachable cannot override a joint-limit refusal.'
          : 'NOTHING was written — not the transform either. This is deliberate: a persisted pose next to the '
          + 'joint angles of the PREVIOUS pose is a silent drift between what the viewer shows and what the replay '
          + 'drives. Pass allowUnreachable=true to move it and EMPTY AxisPos instead.',
        problems: this.problemsFor(found.path),
      });
    }

    const edits: IkEdit[] = [];
    const prevLocal = {
      position: [target.node.position.x, target.node.position.y, target.node.position.z] as [number, number, number],
      quaternion: [target.node.quaternion.x, target.node.quaternion.y, target.node.quaternion.z, target.node.quaternion.w] as [number, number, number, number],
    };
    if (movesPose) {
      const local = localPoseUnder(target.node.parent, pose.world);
      // NO scale in the transform — that is what routes the op to the
      // frozen-safe path and leaves a Unity target's (-1,1,1) mirror alone.
      edits.push({
        kind: 'transformNode', nodePath: found.path,
        transform: { position: local.position, quaternion: local.quaternion },
        prev: prevLocal,
      });
    }
    // The second half of the ONE pair: angles for the new pose (or rail value), or none.
    // plan-2552 S4: a point used by several robots stores no joint solution and keeps its authored rail.
    const shared = movesPose && sharedPointMove(registry, target.node, found.path);
    const moveAngles = shared ? null : solved?.angles;
    const storedSolve = shared ? null : solved;
    if (resolves) edits.push({ kind: 'setField', nodePath: found.path, componentType: 'IKTarget', fieldName: 'AxisPos',
      value: moveAngles ? [...moveAngles] : [], prev: rawExtrasOf(target.node, 'IKTarget')['AxisPos'] });
    for (const [field, value] of Object.entries(fields.fields)) {
      if (resolves && railStoresField(robot, field)) continue; // stored by railEdits
      edits.push({
        kind: 'setField', nodePath: found.path, componentType: 'IKTarget', fieldName: field,
        value, prev: rawExtrasOf(target.node, 'IKTarget')[field],
      });
    }

    edits.push(...railEdits(robot, found.path, target, storedSolve, rawExtrasOf(target.node, 'IKTarget')['ExternalAxisPos'], resolves, rawExtrasOf(target.node, 'IKTarget')['ExternalAxisMode']));
    const committed = await this.commit(route, 'Edit IK waypoint', edits);
    if ('error' in committed) return JSON.stringify({ error: committed.error, ...this.tierBlock() });
    if (resolves) {
      // The transform participant may clear a shared point's pre-solved angles.
      // Keep the live replay state equal to the committed document, including S4.
      const axis = rawExtrasOf(target.node, 'IKTarget')['AxisPos'];
      this.writeLiveAxisPos(target, Array.isArray(axis) ? axis.map(Number) : null);
      syncLiveRail(robot, target, storedSolve);
    }
    this.reportTargetAngles(target, ikPath, found.path);

    return JSON.stringify({
      ok: true,
      ...this.tierBlock(),
      path: found.path,
      name: target.node.name,
      ikPath: found.ikPathPath,
      robot: found.robotPath,
      changed: true,
      ...pointOccurrence(registry, robot, ikPath, target),
      movedPose: movesPose,
      ...(motionAuthorityOf(robot).owner === 'motion-group' ? { warnings: [MOTION_GROUP_POINT_EDIT_HINT] } : {}),
      fieldsWritten: Object.keys(fields.fields),
      ...(storedSolve ? this.solveReport(storedSolve) : solved ? { reachable: solved.reachable } : {}),
      pose: { positionM: pos3(pose.position), eulerDeg: deg3(pose.euler) },
      axisPos: target.AxisPos.map(deg2),
      ...(shared ? {
        warning: sharedPointMoveHint(target.node, found.path, robotsForIKSelection(registry, target.node).length),
      } : solved && !solved.reachable ? {
        warning: 'The waypoint was MOVED and its AxisPos EMPTIED because allowUnreachable was set. The replay now '
          + 'skips it and the Problems panel lists it — which is the honest state, not a silent stale angle set.',
      } : {}),
      persistence: committed.persistence,
      ...persistenceNote(committed.persistence),
      problems: this.problemsFor(found.path),
    });
  }

  /** The reorder itself — the body of `ik.target.reorder`. JSON, `{error}` on refusal. */
  async reorderTargets(fromIndex: number, toIndex: number, pathPath?: string): Promise<string> {
    const found = resolveBoundPath(this.viewer?.registry, pathPath);
    if ('error' in found) return JSON.stringify({ error: found.error, ...this.tierBlock() });
    const { ikPath } = found;

    const route = await this.editRoute();
    if ('error' in route) return JSON.stringify({ error: route.error, ...this.tierBlock() });

    const prevRefs = rawPathArray(ikPath.node);
    const from = Math.trunc(Number(fromIndex));
    const to = Math.trunc(Number(toIndex));
    const target = ikPath.targets[from];
    const refusal = this.viewer && pointCommandRefusal(this.viewer, { targetPath: target ? this.viewer.registry!.getPathForNode(target.node) ?? '' : '', pathPath: found.path, need: 'reorder', fromIndex: from, index: to });
    if (refusal) return JSON.stringify({ error: refusal, ...this.tierBlock() });
    if (from === to) {
      return JSON.stringify({ ok: true, ...this.tierBlock(), path: found.path, moved: false, note: 'fromIndex equals toIndex — nothing to do.' });
    }

    const nextRefs = [...prevRefs];
    const [moved] = nextRefs.splice(from, 1);
    nextRefs.splice(to, 0, moved);
    const stored = await this.pathRefsForStoringDocument(route, ikPath.node, nextRefs);
    if ('error' in stored) return JSON.stringify({ error: stored.error, ...this.tierBlock() });

    const committed = await this.commit(route, 'Reorder IK waypoints', [
      { kind: 'setField', nodePath: found.path, componentType: 'IKPath', fieldName: 'Path', value: stored.value, prev: prevRefs },
    ]);
    if ('error' in committed) return JSON.stringify({ error: committed.error, ...this.tierBlock() });

    const registry = this.viewer?.registry;
    return JSON.stringify({
      ok: true,
      ...this.tierBlock(),
      path: found.path,
      robot: found.robotPath,
      moved: true,
      fromIndex: from,
      toIndex: to,
      order: ikPath.targets.map((t, i) => ({ index: i, name: t.node.name, path: registry?.getPathForNode(t.node) ?? null })),
      persistence: committed.persistence,
      ...persistenceNote(committed.persistence),
    });
  }

  /** Preserve existing MCP/registry envelopes when shared discovery refuses before run().
   * Lookup and cached solution inspection are read-only; no command body or edit runs here. */
  pointRefusalResult(command: 'set' | 'reorder' | 'solve', args: IkTargetSolveArgs & Partial<IkTargetReorderArgs>, reason: string) {
    const failure = (error: string, details: Record<string, unknown>) => ({ ok: false as const, kind: 'threw' as const, reason: error, details });
    if (reason === 'unavailable') return { ok: false as const, kind: 'unavailable' as const, reason };
    if (command === 'reorder') {
      const found = resolveBoundPath(this.viewer?.registry, args.pathPath);
      if ('error' in found) return failure(found.error, this.tierBlock());
      if (reason.startsWith('fromIndex / toIndex must lie') || reason.startsWith('IKPath.Path carries ')) {
        return failure(reason, this.tierBlock());
      }
      return;
    }
    if (typeof args?.targetPath !== 'string' || !args.targetPath.trim()) return;
    const found = resolveRobotPoint(this.viewer?.registry, args.targetPath, args.pathPath);
    if ('error' in found) return failure(found.error, this.tierBlock());
    if (command !== 'solve' || args.configuration !== undefined || args.frozenAngles !== undefined) return;
    if (args.railFrozen != null && !isRailFrozen(args.railFrozen)) {
      return failure('Invalid frozen rail data.', { ok: false, code: 'invalid-rail-frozen' });
    }
    // Busy/document refusals retain the normal registry failure. Only the historic
    // solve diagnostic is a value, produced without running or moving anything.
    const gate = this.viewer && pointCommandRefusal(this.viewer, { targetPath: found.path, pathPath: found.ikPathPath,
      need: 'solve', index: args.solutionIndex, solutionRefusal: () => null });
    if (gate) return;
    const { robot, target } = found;
    const input = { path: found.ikPath, seed: pointSolveContext(robot, target, found.ikPath).seed,
      options: railSolveOpts(robot, target, args.solutionIndex === undefined ? {} : { mode: 'Fixed' }) };
    const entry = inspectPointSolutions(robot, target, args.solutionIndex, input);
    if (reason !== pointSolutionRefusal(robot, target, args.solutionIndex, input)) return;
    const solved = { ...entry.solved, reachable: false, angles: null, selectedIndex: -1,
      refusal: entry.refusal ?? reason };
    defaultRail(robot, target, solved);
    return { ok: true as const, value: this.solveTargetFailure(found.path, target, solved) };
  }

  protected solveTargetFailure(path: string, target: import('../engine/rv-ik-target').RVIKTarget, solved: IkSolveOutcome): Record<string, unknown> {
    return {
      ok: false, ...this.tierBlock(), path, reachable: false, applied: false, ...railReport(solved),
      refusal: solved.refusal,
      ...(solved.refusalCode === 'frozen-angles-mismatch' ? { error: `frozen-angles-mismatch: ${solved.refusal}` } : {}),
      ...(solved.refusalCode ? { code: solved.refusalCode } : {}),
      solveFrame: solved.solveFrame, solver: solved.solver, solutionCount: solved.solutions.length,
      axisPos: target.AxisPos.map(deg2),
      hint: 'The robot was not moved and AxisPos was left as it is. Move the waypoint with '
        + 'ik.target.set, or read web_query("ik.robot.chain", {path}) for the joint limits.',
      problems: this.problemsFor(path),
    };
  }

  /** Re-check authority before solving, and again before the existing pose write. */
  async solveTarget(targetPath: string, solutionIndex?: number, railFrozenArg?: unknown, pathPath?: string,
    configuration?: ArmConfiguration, frozenAngles?: number[]): Promise<string> {
    const found = resolveRobotPoint(this.viewer?.registry, targetPath, pathPath);
    if ('error' in found) return JSON.stringify({ error: found.error, ...this.tierBlock() });
    const { target, ikPath, robot } = found;

    const route = await this.editRoute();
    if ('error' in route) return JSON.stringify({ error: route.error, ...this.tierBlock() });

    const refusal = this.viewer && pointCommandRefusal(this.viewer, { targetPath: found.path, pathPath: found.ikPathPath, need: 'solve', index: solutionIndex, solutionRefusal: () => null });
    if (refusal) return JSON.stringify({ error: refusal });
    robot.node.updateWorldMatrix(true, false);
    if (railFrozenArg != null && !isRailFrozen(railFrozenArg)) return JSON.stringify({ ok: false, code: 'invalid-rail-frozen', error: 'Invalid frozen rail data.' });
    const frozen = isRailFrozen(railFrozenArg) && (railFrozenArg.angles !== undefined || externalAxisOf(robot)) ? railFrozenArg : undefined;
    const invalid = configurationArgument(configuration, solutionIndex);
    if (invalid) return JSON.stringify({ error: invalid, code: invalid });
    const context = pointSolveContext(robot, target, ikPath);
    const ref = frozen ? { ...context.reference, seed: frozen.reference } : context.reference;
    const want = solutionIndex;
    target.node.updateWorldMatrix(true, false);
    const solved = frozenAngles !== undefined ? replayPoint(robot, target.node.matrixWorld, frozenAngles, frozen?.mm ?? undefined)
      : frozen?.angles ? replayFrozenRail(robot, target.node.matrixWorld, frozen)
      : solvePoint(robot, target.node.matrixWorld, ref, want, { ...(frozen ? frozenSolveOpts(frozen) : railSolveOpts(robot, target, want === undefined ? {} : { mode: 'Fixed' })),
        claim: context.claim }, configuration);
    if (configuration && configuration !== 'Auto') {
      const problem = solved.refusal ?? (solved.angles && frozenConfigurationRefusal(robot, configuration, solved.angles))
        ?? linRefusal(robot, target, ikPath, configuration, this.viewer?.registry ?? undefined);
      if (problem) return JSON.stringify({ error: problem, code: problem.split(':')[0] });
    }
    if (frozen) keepFrozenMode(solved, frozen);
    else if (want !== undefined && externalAxisOf(robot)) solved.externalAxisMode = target.ExternalAxisMode;
    defaultRail(robot, target, solved);

    if (!solved.reachable) {
      this.reportTargetAngles(target, ikPath, found.path);
      return JSON.stringify(this.solveTargetFailure(found.path, target, solved));
    }

    // A change of motion ownership can suppress preview, never change the chosen turns.
    const busy = context.busy || pointSolveContext(robot, target).busy;
    const normalized = solved.angles;
    if (!normalized) return JSON.stringify({ ok: false, changed: false, reachable: false,
      refusal: 'The complete pose is unreachable within joint limits.', code: 'joint-limits', ...this.tierBlock() });
    solved.angles = normalized;
    const beforeWrite = this.viewer && pointCommandRefusal(this.viewer, { targetPath: found.path, pathPath: found.ikPathPath,
      need: 'solve', index: solutionIndex, solutionRefusal: () => solved.refusal });
    if (beforeWrite) return JSON.stringify({ error: beforeWrite });
    // A busy solve authors the ghost configuration; only a free robot is posed.
    const posing = !busy && !pointSolveContext(robot, target).busy;
    if (posing) {
      previewRail(robot, solved);
      if (!applyAnglesToDrives(robot, normalized, normalized)) return JSON.stringify({ ok: false, changed: false,
        refusal: 'The complete pose is unreachable within joint limits.', code: 'joint-limits', ...this.tierBlock() });
    }
    // S4 (shared point -> no AxisPos) applies to MOVING a point (ik.target.set / gizmo), not to picking
    // one of its configurations: both parents stored the chosen solution here.
    const storedAngles = normalized;
    const storedSolve = solved;
    const prevAxis = rawExtrasOf(target.node, 'IKTarget')['AxisPos'];
    const committed = await this.commit(route, 'Solve IK waypoint', [
      ...railEdits(robot, found.path, target, storedSolve, rawExtrasOf(target.node, 'IKTarget')['ExternalAxisPos'], true, rawExtrasOf(target.node, 'IKTarget')['ExternalAxisMode']),
      { kind: 'setField', nodePath: found.path, componentType: 'IKTarget', fieldName: 'AxisPos', value: storedAngles, prev: prevAxis },
    ]);
    if ('error' in committed) return JSON.stringify({ error: committed.error, ...this.tierBlock() });
    this.writeLiveAxisPos(target, storedAngles);
    syncLiveRail(robot, target, storedSolve);
    this.reportTargetAngles(target, ikPath, found.path);

    // Prove it: forward kinematics of the applied angles against the waypoint.
    const chain = robot.getAxisDrives().length === 6 && robot.WristType === 'Spherical' ? robot.getPieperJointChain() : robot.getJointChain();
    const fk = chain ? chainFk(chain, solved.angles!) : null;
    const fkPosition: Vec3 = [0, 0, 0];
    const refQ: Quat = [0, 0, 0, 1];
    targetPoseInBase(robot.node.matrixWorld, target.node.matrixWorld, fkPosition, refQ, 'chain');

    return JSON.stringify({
      ok: true,
      ...this.tierBlock(),
      path: found.path,
      name: target.node.name,
      ikPath: found.ikPathPath,
      robot: found.robotPath,
      reachable: true,
      applied: posing,
      ...pointOccurrence(this.viewer!.registry!, robot, ikPath, target),
      ...this.solveReport(solved),
      axisPos: storedAngles.map(deg2),
      ...(!posing ? { preview: true } : {}),
      ...(motionAuthorityOf(robot).owner === 'motion-group' ? { warnings: [MOTION_GROUP_POINT_EDIT_HINT] } : {}),
      verify: fk
        ? {
          positionErrorMm: Math.round(positionErrorMm(fk.tcp.pos, fkPosition, isSerialChain(chain) ? robot.node.matrixWorld.elements : undefined) * 100) / 100,
          orientationErrorDeg: Math.round(orientationErrorDeg(fk.tcp.quat, refQ) * 100) / 100,
          note: 'Forward kinematics of the applied configuration against the waypoint node, in the chain frame — '
            + 'the same measurement web_query("ik.robot.verifyFk", {path}) makes.',
        }
        : null,
      persistence: committed.persistence,
      ...persistenceNote(committed.persistence),
      problems: this.problemsFor(found.path),
    });
  }

  // ─── Phase 3 helpers ───────────────────────────────────────────────────

  /** The solve half of an answer — frame, solver and every branch, never just a boolean. */
  protected solveReport(solved: PointOutcome): Record<string, unknown> {
    return {
      reachable: solved.reachable,
      solveFrame: solved.solveFrame,
      solver: solved.solver,
      ...railReport(solved),
      solutionCount: solved.solutions.length,
      selectedSolution: solved.selectedIndex,
      ...solved.decision,
      ...(solved.angles ? { angles: solved.angles } : {}),
      solutions: solved.solutions.map((s, i) => ({ index: i, anglesDeg: s.map(deg2) })),
      // Never silent: the limits are allowed to shrink the choice, but they say
      // so (plan-772 Phase 5). `solutionCount` counts what SURVIVED them.
      ...(solved.limitRejected > 0
        ? {
          limitRejectedSolutions: solved.limitRejected,
          limitRejectedAxes: solved.limitRejectedAxes.map((i) => `A${i + 1}`),
          limitNote: `${solved.limitRejected} geometrically reachable configuration(s) were discarded because a `
            + 'joint limit refuses them in every 360° representation. The solver itself is not given the limits, '
            + 'so this is a rejection and not a search — web_query("ik.robot.chain", {path}) lists the limits.',
        }
        : {}),
    };
  }

  resolveImplicitPath(want?: string): string {
    return boundPathAddress(this.viewer?.registry, want);
  }

  /**
   * The live half of the pose-and-angles pair, and the "does it replay" entry.
   *
   * Both live in `rv-ik-authoring.ts` since plan-772 Phase 5 / plan-773 Phase 4,
   * because the gizmo needs the exact same two writes and two implementations of
   * the AxisPos instance write would be a way to drift. These thin wrappers keep
   * the call sites below reading as before.
   */
  protected writeLiveAxisPos(
    target: import('../engine/rv-ik-target').RVIKTarget, angles: readonly number[] | null,
  ): void {
    writeLiveAxisPos(target, angles);
  }

  protected reportTargetAngles(
    target: import('../engine/rv-ik-target').RVIKTarget, ikPath: RVIKPath, nodePath: string,
  ): void {
    reportTargetReplayAngles(target, ikPath, nodePath);
  }

  /** Capture the active document. No-store viewers retain their explicit live-only route. */
  protected async editRoute(): Promise<{ writer: RobotDocumentWriter } | { live: true } | { error: string }> {
    const gate = robotCommandRefusal('author', this.viewer!);
    if (gate) return { error: gate };
    const writer = robotDocumentWriter(this.viewer!);
    if (getActivePersistenceTarget() === 'asset' && !writer) return { error: 'No document is open in the editor' };
    return writer ? { writer } : { live: true };
  }

  /**
   * Apply a list of edits as ONE undoable step, or live when there is no store.
   *
   * The op route is the authority: its executors write the live extras, re-apply
   * the schema and re-resolve every IKPath, so the read-back below is the scene
   * answering rather than this file echoing. The live route exists for the
   * no-store case only and does the same four things by hand.
   */
  /** plan-2484: whole-list `IKPath.Path` edits store placed content in the outer document (live route: unchanged). */
  protected async pathRefsForStoringDocument(route: { writer: RobotDocumentWriter } | { live: true }, node: Object3D, nextRefs: unknown[]) {
    const registry = this.viewer?.registry;
    if (!registry || !('writer' in route)) return { value: nextRefs };
    const { placedWholeValueEdit } = await import('../engine/rv-reference-live-writer');
    return placedWholeValueEdit(registry, node, 'IKPath', 'Path', nextRefs, this.viewer?.currentModelRoot);
  }

  protected async commit(
    route: { writer: RobotDocumentWriter } | { live: true }, label: string, edits: readonly IkEdit[],
  ): Promise<{ persistence: 'asset' | 'scene' | 'none' } | { error: string }> {
    const viewer = this.viewer;
    if (!viewer) return { error: 'No viewer.' };
    for (const edit of edits) {
      if (edit.kind !== 'addNode') continue;
      const refusal = refuseAddInPlacedContent(viewer.registry, edit.spec.parentPath);
      if (refusal) return { error: refusal };
    }
    try {
      // Point deletion always uses the captured writer's transaction, including
      // consumer cleanup. Keep main's scene composite path for pose edits.
      const store = 'writer' in route && route.writer.persistence === 'scene'
        && !edits.some(edit => edit.kind === 'removeNode') ? getSceneStore() : undefined;
      if (store && 'writer' in route) {
        const { freshOpId } = await import('./scene/rv-scene-edits');
        // Built as a typed union member, NOT spread-and-cast: a cast would
        // let a field name or a payload shape drift away from the executor
        // that has to read it, and this is exactly the place where that
        // would show up only at runtime.
        const primitive = (edit: Exclude<IkEdit, { kind: 'addNode' }>): RvScenePrimitiveOp => {
          const header = { id: freshOpId(), ts: Date.now(), schemaV: 1 as const };
          switch (edit.kind) {
            case 'removeNode':
              return { ...header, kind: 'removeNode', nodePath: edit.nodePath, spec: edit.spec, ...(edit.authored ? { authored: true } : {}) };
            case 'setField':
              return {
                ...header, kind: 'setField', nodePath: edit.nodePath,
                componentType: edit.componentType, fieldName: edit.fieldName,
                value: edit.value, prev: edit.prev,
              };
            default:
              return {
                ...header, kind: 'transformNode', nodePath: edit.nodePath,
                transform: edit.transform, prev: edit.prev,
              };
          }
        };
        if (!route.writer.isCurrent()) throw new Error('Document changed while editing robot points');
        // plan-2516 R3: a list that MOVES a node (and adds/removes none) goes to the
        // document as ONE composite, so the transform-commit path sees the whole
        // step — the AxisPos solved here included — and applies it atomically.
        if (edits.some(e => e.kind === 'transformNode') && edits.every(e => e.kind === 'setField' || e.kind === 'transformNode')) {
          await store.applyOp(makeSceneComposite(label, edits.map(e => primitive(e as Exclude<IkEdit, { kind: 'addNode' }>))));
        } else {
          await store.withTransaction(label, async () => {
            for (const edit of edits) {
              if (edit.kind === 'addNode') {
                await route.writer.createNode(edit.spec, { nodeId: edit.nodeId });
                continue;
              }
              await store.applyOp(primitive(edit));
            }
          });
        }
      } else if ('writer' in route) {
        // plan-2520 Phase 3: the document open in the editor — one transaction, its own history.
        await route.writer.withTransaction(label, async () => {
          if (edits.some(edit => edit.kind === 'transformNode')
            && edits.every(edit => edit.kind === 'transformNode' || edit.kind === 'setField')) {
            const { freshOpId } = await import('./scene/rv-scene-edits');
            const ops = edits.map(edit => ({ ...edit, id: freshOpId(), ts: Date.now(), schemaV: 1 as const }));
            await route.writer.applyPose(label, ops);
            return;
          }
          for (const edit of edits) {
            switch (edit.kind) {
              case 'addNode': await route.writer.createNode(edit.spec, { nodeId: edit.nodeId }); break;
              case 'removeNode': await route.writer.deleteNode(edit.nodePath, edit.spec); break;
              case 'setField': await route.writer.setField(edit.nodePath, edit.componentType, edit.fieldName, edit.value, edit.prev); break;
              case 'transformNode': await route.writer.setTransform(edit.nodePath, edit.transform, edit.prev); break;
            }
          }
        });
      } else {
        // The same four things the executors do, by hand — including the two
        // halves of a field write: the extras (clone-on-write, so memoised
        // inspector rows re-render) and the live instance through the schema.
        const [{ applyLocalPose }, { writeUserDataField, reapplySchemaForComponent }] = await Promise.all([
          import('../engine/rv-node-transform'),
          import('./scene/rv-scene-executors'),
        ]);
        for (const edit of edits) {
          if (edit.kind === 'addNode') {
            const registry = viewer.registry!;
            const id = reserveNodeId(registry, registry.rootOfOccurrence(''), edit.nodeId);
            if (!viewer.createComponentNode(edit.spec, id)) return { error: `The node "${edit.nodePath}" could not be created (parent missing).` };
          } else if (edit.kind === 'removeNode') {
            if (edit.authored && viewer.registry) removeAuthoredSubtree(viewer.registry, edit.nodePath);
            else viewer.removeComponentNode(edit.nodePath);
          } else if (edit.kind === 'setField') {
            writeUserDataField(viewer, edit.nodePath, edit.componentType, edit.fieldName, edit.value);
            reapplySchemaForComponent(viewer, edit.nodePath, edit.componentType);
          } else {
            const node = viewer.registry?.getNodeExact(edit.nodePath);
            if (node) applyLocalPose(node, edit.transform.position, edit.transform.quaternion);
          }
        }
        viewer.rebuildIKPaths?.();
      }
    } catch (e) {
      return { error: `The edit could not be applied: ${e instanceof Error ? e.message : String(e)}` };
    }
    viewer.rebuildIKPaths?.();
    viewer.markRenderDirty();
    return { persistence: 'writer' in route ? route.writer.persistence : 'none' };
  }
}

/** How many decimals a length in meters is reported with (0.1 mm). */
export function m4(v: number): number {
  return Math.round(v * 1e4) / 1e4;
}

/** Degrees, two decimals — the precision `ik_get_state` prints. */
export function deg2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** A position triple, rounded for the answer. */
export function pos3(v: readonly number[]): [number, number, number] {
  return [m4(v[0] ?? 0), m4(v[1] ?? 0), m4(v[2] ?? 0)];
}

export type IkEdit =
  | { kind: 'addNode'; nodePath: string; spec: RuntimeNodeSpec; nodeId: string }
  | { kind: 'removeNode'; nodePath: string; spec: RuntimeNodeSpec; authored?: true }
  | { kind: 'setField'; nodePath: string; componentType: string; fieldName: string; value: unknown; prev: unknown }
  | {
    kind: 'transformNode'; nodePath: string;
    transform: { position: [number, number, number]; quaternion: [number, number, number, number] };
    prev: { position: [number, number, number]; quaternion: [number, number, number, number] };
  };

/** Degrees, two decimals — the precision a joint angle is reported with. */
export function deg3(v: readonly number[]): [number, number, number] {
  return [deg2(v[0] ?? 0), deg2(v[1] ?? 0), deg2(v[2] ?? 0)];
}

/** What `persistence` means for the caller, in a sentence. */
export function persistenceNote(p: 'asset' | 'scene' | 'none'): Record<string, string> {
  if (p === 'asset') return { persistenceNote: 'Booked into the document open in the editor as one undo step; save writes it into its GLB.' };
  return p === 'scene'
    ? { persistenceNote: 'Booked into the scene op log as one undo step — editor.undo takes it back, and the draft autosave keeps it.' }
    : { persistenceNote: 'Applied LIVE only: no document is open in the planner in this session, so the change is lost on reload. Nothing was persisted.' };
}

/** The raw extras of one component on a node — the untouched export. */
export function rawExtrasOf(node: Object3D, type: string): Record<string, unknown> {
  return ((node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.[type]) ?? {};
}

/** `IKPath.Path` as written, as an array (an absent or malformed field is empty). */
export function rawPathArray(ikPathNode: Object3D): unknown[] {
  const raw = rawExtrasOf(ikPathNode, 'IKPath')['Path'];
  return Array.isArray(raw) ? [...raw] : [];
}

/** A world pose expressed in `parent`'s (possibly frozen) local frame. */
export function localPoseUnder(parent: Object3D | null, world: Matrix4): {
  position: [number, number, number]; quaternion: [number, number, number, number]; scale: [number, number, number];
} {
  const m = new Matrix4().copy(world);
  if (parent) m.premultiply(new Matrix4().copy(parent.matrixWorld).invert());
  const p = new Vector3();
  const q = new Quaternion();
  const s = new Vector3();
  m.decompose(p, q, s);
  return { position: [p.x, p.y, p.z], quaternion: [q.x, q.y, q.z, q.w], scale: [s.x, s.y, s.z] };
}

export interface IkTargetSetArgs {
  readonly pathPath?: string; readonly index?: number; readonly frozenAngles?: number[];
  readonly targetPath: string; readonly positionJson?: string; readonly rotationJson?: string;
  readonly fieldsJson?: string; readonly allowUnreachable?: boolean; readonly railFrozen?: RailFrozen;
  readonly storeUnreachablePose?: boolean;
}

export interface IkTargetSolveArgs {
  readonly pathPath?: string; readonly index?: number; readonly frozenAngles?: number[]; readonly configuration?: ArmConfiguration;
  readonly targetPath: string; readonly solutionIndex?: number; readonly railFrozen?: RailFrozen }

export interface IkTargetReorderArgs {
  readonly fromIndex: number; readonly toIndex: number; readonly pathPath?: string;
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

const pointToolsByViewer = new WeakMap<RVViewer, RobotPointCommandTools>();
const pointTools = (ctx: { viewer: RVViewer }): RobotPointCommandTools => {
  if (!ctx.viewer) return new RobotPointCommandTools(() => ctx.viewer);
  let tools = pointToolsByViewer.get(ctx.viewer);
  if (!tools) {
    const viewer = ctx.viewer;
    tools = new RobotPointCommandTools(() => viewer);
    pointToolsByViewer.set(viewer, tools);
  }
  return tools;
};

export const ikTargetSet: CommandImpl<IkTargetSetArgs, Record<string, unknown>> = {
  enabled: (ctx, a) => { const reason = pointCommandRefusal(ctx.viewer, { targetPath: a?.targetPath, pathPath: a?.pathPath, need: 'edit' }); return reason ? { reason } : true; },
  refusalResult: (ctx, a, reason) => pointTools(ctx).pointRefusalResult('set', a, reason),
  run: async (ctx, a) => valueOrThrowToolJson(await pointTools(ctx).setTarget(
    a.targetPath, a?.positionJson, a?.rotationJson, a?.fieldsJson, a?.allowUnreachable, a?.railFrozen, a?.storeUnreachablePose === true, a?.pathPath, a?.frozenAngles,
  )),
  recordedArgs: recordedPointArgs,
  resolveArgs: (ctx, a) => {
    if (a?.railFrozen != null && !isRailFrozen(a.railFrozen)) throw new Error('invalid-rail-frozen: Invalid frozen rail data.');
    const hit = resolveRobotPoint(ctx.viewer?.registry, a?.targetPath, a?.pathPath);
    if ('error' in hit) throw new Error(hit.error);
    const targetPath = hit.address;
    const fieldsJson = ikStr(a?.fieldsJson);
    hit.target.node.updateWorldMatrix(true, false);
    const pose = buildWorldPose(hit.target.node.matrixWorld, a.positionJson, a.rotationJson);
    if ('error' in pose) throw new Error(pose.error);
    const moving = a.positionJson !== undefined || a.rotationJson !== undefined;
    const railFrozen = isRailFrozen(a?.railFrozen) ? a.railFrozen : pointTools(ctx).resolveRailFrozenSet(targetPath, a?.positionJson, a?.rotationJson, fieldsJson, a.pathPath);
    return {
      targetPath, ...pointOccurrence(ctx.viewer.registry!, hit.robot, hit.ikPath, hit.target),
      positionJson: moving ? a.positionJson ?? JSON.stringify(pose.position) : undefined,
      rotationJson: moving ? a.rotationJson ?? JSON.stringify(pose.euler) : undefined,
      fieldsJson,
      allowUnreachable: a?.allowUnreachable === true,
      ...(a?.storeUnreachablePose === true ? { storeUnreachablePose: true } : {}),
      ...(railFrozen ? { railFrozen } : {}),
    };
  },
};

export const ikTargetReorder: CommandImpl<IkTargetReorderArgs, Record<string, unknown>> = {
  refusalResult: (ctx, a, reason) => pointTools(ctx).pointRefusalResult('reorder', { ...a, targetPath: '' }, reason),
  enabled: (ctx, a) => {
    if (ikNum(a?.fromIndex) === undefined || ikNum(a?.toIndex) === undefined) return { reason: 'fromIndex and toIndex are required (0-based)' };
    const found = resolveBoundPath(ctx.viewer.registry, a?.pathPath);
    if ('error' in found) return { reason: found.error };
    const path = found.ikPath, pathPath = found.path;
    const target = path.targets[a.fromIndex];
    const reason = pointCommandRefusal(ctx.viewer, { targetPath: target ? ctx.viewer.registry!.getPathForNode(target.node) ?? '' : '', pathPath,
      need: 'reorder', fromIndex: a.fromIndex, index: a.toIndex });
    return reason ? { reason } : true;
  },
  run: async (ctx, a) => valueOrThrowToolJson(
    await pointTools(ctx).reorderTargets(a.fromIndex, a.toIndex, a?.pathPath),
  ),
  resolveArgs: (ctx, a) => ({
    fromIndex: ikNum(a?.fromIndex) ?? 0,
    toIndex: ikNum(a?.toIndex) ?? 0,
    pathPath: pointTools(ctx).resolveImplicitPath(a?.pathPath),
  }),
};

export const ikTargetSolve: CommandImpl<IkTargetSolveArgs, Record<string, unknown>> = {
  refusalResult: (ctx, a, reason) => pointTools(ctx).pointRefusalResult('solve', a, reason),
  enabled: (ctx, a) => {
    const frozen = a?.railFrozen;
    // Frozen replay has its own FK/limit validation and diagnostic codes. It must work without a provider.
    if (frozen != null && !isRailFrozen(frozen)) return { reason: 'Invalid frozen rail data.', details: { code: 'invalid-rail-frozen' } };
    const invalid = configurationArgument(a?.configuration, a?.solutionIndex);
    if (invalid) return { reason: invalid, details: { code: invalid } };
    const q = a?.frozenAngles ?? frozen?.angles;
    const frozenRefusal = () => {
      if (!a.configuration || a.configuration === 'Auto') return null;
      const hit = resolveRobotPoint(ctx.viewer.registry, a.targetPath, a.pathPath);
      if ('error' in hit) return hit.error;
      return (q && frozenConfigurationRefusal(hit.robot, a.configuration, q))
        ?? linRefusal(hit.robot, hit.target, hit.ikPath, a.configuration, ctx.viewer.registry ?? undefined);
    };
    const reason = pointCommandRefusal(ctx.viewer, { targetPath: a?.targetPath, pathPath: a?.pathPath, need: 'solve',
      index: a?.solutionIndex, solution: { configuration: a?.configuration },
      ...(frozen !== undefined || a?.frozenAngles !== undefined ? { solutionRefusal: frozenRefusal } : {}) });
    return reason ? { reason, ...(a?.configuration ? { details: { code: reason.split(':')[0] } } : {}) } : true;
  },
  run: async (ctx, a) => valueOrThrowToolJson(
    await pointTools(ctx).solveTarget(a.targetPath, a?.solutionIndex, a?.railFrozen, a?.pathPath, a?.configuration, a?.frozenAngles),
  ),
  recordedArgs: recordedPointArgs,
  resolveArgs: (ctx, a) => {
    if (a?.railFrozen != null && !isRailFrozen(a.railFrozen)) throw new Error('invalid-rail-frozen: Invalid frozen rail data.');
    const hit = resolveRobotPoint(ctx.viewer?.registry, a?.targetPath, a?.pathPath);
    if ('error' in hit) throw new Error(hit.error);
    const targetPath = hit.address;
    const solutionIndex = ikNum(a?.solutionIndex);
    const invalid = configurationArgument(a?.configuration, solutionIndex);
    if (invalid) throw new Error(invalid);
    if (a?.configuration && !a.railFrozen && !a.frozenAngles) {
      const reason = pointSolutionRefusal(hit.robot, hit.target, solutionIndex, {
        configuration: a.configuration, path: hit.ikPath, registry: ctx.viewer.registry! });
      if (reason) throw new Error(reason);
    }
    const railFrozen = isRailFrozen(a?.railFrozen) ? a.railFrozen : pointTools(ctx).resolveRailFrozenSolve(targetPath, solutionIndex, a.pathPath);
    return { targetPath, solutionIndex, ...pointOccurrence(ctx.viewer.registry!, hit.robot, hit.ikPath, hit.target),
      ...(a.configuration ? { configuration: a.configuration } : {}), ...(railFrozen ? { railFrozen } : {}) };
  },
};
