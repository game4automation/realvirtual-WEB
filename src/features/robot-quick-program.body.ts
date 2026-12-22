// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import '../core/hmi/IKTargetQuickEdit'; // point editing content arrives with the robot feature
import { registerWorkObjectHomeEditors } from '../core/hmi/rv-robot-field-editors';
import { coupledPathPort } from '../core/engine/rv-ik-path-workobject';
import { RobotSolutionMenuRuntime } from '../core/hmi/robot-solution-menu-runtime';
import { pointConfigurations, solvePointGesture } from '../core/hmi/robot-point-solution-authority';
import type { RVViewer } from '../core/rv-viewer';
import { isReleased } from '../core/rv-release-gate';
import { isRemoteOwnershipActive } from '../core/engine/rv-slot-authority';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { installRobotHoverMenu } from '../core/hmi/robot-hover-menu';
import { createRobotPointToolbar } from '../core/hmi/robot-point-toolbar';
import { robotRunRefusal, robotRemoveRefusal } from '../core/hmi/robot-quick-commands';
import { TickStage } from '../core/rv-tick-stages';
import { pointKindsFor } from '../core/engine/rv-robot-point-kinds';
import { robotTools } from '../core/engine/rv-robot-tools-port';
import { clearRobotPositionFollowerWarning } from '../core/engine/rv-robot-follower-warning';
import { followerInputAuthority, invalidateRobotAuthority, motionAuthorityOf } from '../core/engine/rv-robot-motion-authority';
import { pointValues, setPointValue, pointFieldName, pushPointEditState } from '../core/hmi/robot-point-editor-values';
import { clearDocumentFacts, robotPointDocumentRefusal } from '../core/hmi/robot-point-document-gate';
export { robotDocumentWork, robotPointDocumentRefusal } from '../core/hmi/robot-point-document-gate';
import { robotDocumentWriter } from '../core/hmi/robot-document-writer';
import { commitPointEdit, commitPointPose, createPointEditSession, trackDocumentCommand } from '../core/hmi/robot-point-edit-command';
import { persistPointPose } from '../core/hmi/robot-point-editor-persistence';
import { ikTargetTransformParticipant } from '../core/hmi/robot-point-transform-participant';
import { registerTransformCommitParticipant } from '../core/engine/rv-transform-commit-participants';
import { createRobotPointGizmo } from '../core/engine/rv-robot-point-gizmo';
import { pointDisplayWorld, pointAuthorWorld, pointDisplayRail } from '../core/engine/rv-robot-point-display';
import { RVRobotGhost } from '../core/engine/rv-robot-ghost';
import { busyPointPreview, busyPointFrame, showBusyPoint, clearBusyPoint, pointEditActive, pushEditState } from '../core/engine/rv-robot-point-preview';
import { RobotPointMarkers } from '../core/engine/rv-robot-point-markers';
import { RobotPointTriads } from '../core/engine/rv-robot-point-triads';
import { pathVisualFactory } from '../core/engine/rv-path-visual';
import { createRobotPointNames } from '../core/engine/rv-robot-point-names';
import { installPointGhostSlot } from '../core/engine/rv-path-point-ghost-session';
import { createSamplePort, invalidateSamples, watchSampleDisplacement } from '../core/engine/rv-robot-own-program';
import { registerIkPathRoleWriteRule } from '../core/hmi/rv-ikpath-role-rule';
import { registerIkPathSampleAction } from '../core/hmi/ik-path-sample-action';
import type { NodeRegistry } from '../core/engine/rv-node-registry';
import {
  pointEditorDocument, pointEditorFrame, pointEditorRefusal, pointEditorEditRefusal, robotPointDisplayRefusal, pointEditorMotionRefusal, pointEditorSelection,
  releasePointEditor, removeRobotPointEditor, resetRobotPath, startRobotPath, yieldRobotPointEditor,
  validatePointEditors, editorOwnerOf, pointHoverCandidate,
} from '../core/engine/rv-robot-point-editor';
import { axesOf } from '../core/engine/rv-axis-ownership';
import { robotManualMotionOf, stepRobotManualMotions, stopAllRobotManualMotions, stopRobotManualMotion, validateRobotManualMotionPresence } from '../core/engine/rv-robot-manual-motion';
import { updateRobotJogs } from '../core/engine/rv-robot-jog';
import { installFollowerHandover, retireRobotMotion, ROBOT_MOTION_TAKEOVER, setPathMotion, takeOverRobotMotion } from '../core/engine/rv-robot-motion-epoch';
import { clearProblem, clearProblemsOfCode } from '../core/hmi/problems-store';
import { commandRegistry } from '../core/hmi/rv-command-registry';
import { robotQuickDescriptors, robotStopDescriptor, robotSelectFirstProblemDescriptor } from '../core/hmi/robot-command-descriptors';
import { robotReachCheckDescriptor } from '../core/hmi/robot-reach-command';
import { robotPathCommandDescriptors } from '../core/hmi/robot-path-command-descriptors';
import { RobotExportWindowsHost } from '../core/hmi/RobotExportWindowsHost';
import { robotExportWindowFor, type RobotExportWindowStore } from '../core/hmi/robot-export-window-store';
import { registerRobotSwapRebinder } from '../core/engine/rv-robot-swap-rebinder';
import { watchRobotSwapReachability } from '../core/hmi/robot-swap-reachability';

const solutionMenus = new WeakMap<RVViewer, RobotSolutionMenuRuntime>();
const menus = new WeakMap<RVViewer, ReturnType<typeof installRobotHoverMenu>>();

/**
 * plan-2404 Phase 2c (K4/R2-3): a live, forced or remote acquisition of an axis of a
 * running IK path ends the run with a named reason and frees its overwrite. Runs in the same PRE pass as the manual
 * sessions - after the binding replay (order 50), before the drive loop - so the slot's simulation consumer already
 * shows the external value in this tick (signals 5), also for an acquisition made in PRE. Reached through the plugin
 * context only (`ikPaths`, a read-only view; plugins 1): each run that holds a motion record is checked exactly once
 * per pass (motionAuthorityOf, cached per robot); an idle pass checks no authority and allocates nothing.
 */
function stepPathTakeovers(ctx: PluginContext | null): void {
  const paths = ctx?.ikPaths;
  if (!paths || paths.length === 0) return;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i], drives = path.motionDrives, robot = path.robot;
    if (drives === null || !robot) continue;
    const authority = motionAuthorityOf(robot);
    if (authority.owner === 'live' || authority.owner === 'forced') takeOverRobotMotion(drives, ROBOT_MOTION_TAKEOVER + authority.reason, !isRemoteOwnershipActive());
  }
}

/** Context-only lifecycle host; model content is never scanned during init (plugins 1/3/4). */
class RobotMotionRuntime implements RVViewerPlugin {
  readonly id = 'robot-motion-runtime';
  readonly core = true;
  readonly slots = [{ slot: 'overlay' as const, component: RobotExportWindowsHost }];
  private offs: Array<() => void> = [];
  private context: PluginContext | null = null;
  private ticked = false;
  constructor(private readonly menu: ReturnType<typeof installRobotHoverMenu>, private readonly exportWindow: RobotExportWindowStore,
    private readonly watchReachability: () => () => void, private readonly registry: () => NodeRegistry | null, private readonly solutions: RobotSolutionMenuRuntime) {}
  init(_viewer: RVViewer, ctx?: PluginContext): void {
    if (!ctx) return;
    this.context = ctx; this.menu.start(); this.solutions.start(); this.listen(ctx);
  }
  private listen(ctx: PluginContext): void {
    if (this.offs.length) return;
    this.offs.push(this.watchReachability());
    this.offs.push(ctx.events.on('simulation-reset', stopAllRobotManualMotions));
    this.offs.push(ctx.events.on('selection-changed', snap => { if (snap.primaryNode) this.menu.touch(snap.primaryNode); }));
    this.offs.push(ctx.events.on('component-field-changed', data => {
      const node = ctx.nodes?.getNode(data.nodePath); if (node) this.menu.touch(node);
      if (['IKPath', 'IKTarget', 'RobotIK'].includes(data.componentType)) this.menu.invalidate();
    }));
    for (const event of ['layout-content-added', 'layout-content-removed', 'placements-materialized',
      'editor-structure-changed', 'component-reloaded', 'component-field-changed'] as const) {
      this.offs.push(ctx.events.on(event, () => {
        invalidateRobotAuthority(); invalidateSamples(); if (event !== 'component-field-changed') this.menu.invalidate();
      }));
    }
    // plan-2585: the derived sample state follows every structure change; a displaced self-started sample stops.
    this.offs.push(ctx.events.on('ik-paths-rebuilt', invalidateSamples));
    this.offs.push(watchSampleDisplacement(this.registry));
    // Binding replay runs at PRE order 50. Validate after incoming values, before drive consumers.
    this.offs.push(ctx.simLoop.onTick(TickStage.PRE, dt => {
      validatePointEditors(); stepRobotManualMotions(dt); stepPathTakeovers(this.context); this.ticked = true;
    }, 1000));
  }
  onBeforeFrame(): void {
    if (!this.ticked || this.context?.simLoop.isPaused()) { validatePointEditors(); stepRobotManualMotions(null); stepPathTakeovers(this.context); }
    // Removal or a component replacement can occur after PRE. Recheck presence
    // before rendering, retaining one authority/profile check per simulation tick.
    else validateRobotManualMotionPresence();
    this.ticked = false; updateRobotJogs(); this.menu.refresh(); this.solutions.frame();
  }
  onModelLoaded(): void { this.menu.start(); this.solutions.start(); }
  onModelCleared(): void { this.solutions.stop(); clearProblemsOfCode('ik-target-move-robot'); clearProblemsOfCode('robot-follower-handover'); this.exportWindow.close(); this.menu.stop(); stopAllRobotManualMotions(); invalidateRobotAuthority(); clearDocumentFacts(); this.ticked = false; }
  onDeactivate(): void {
    this.solutions.stop();
    clearProblemsOfCode('ik-target-move-robot');
    clearProblemsOfCode('robot-follower-handover');
    this.exportWindow.close();
    this.menu.stop();
    for (const off of this.offs.splice(0)) off();
    stopAllRobotManualMotions(); invalidateRobotAuthority(); clearDocumentFacts(); this.ticked = false;
  }
  onActivate(): void { if (this.context) { this.menu.start(); this.solutions.start(); this.listen(this.context); } }
  dispose(): void { this.onDeactivate(); this.context = null; }
}

export function activate(viewer: RVViewer): void | Promise<void> {
  robotTools.pointKinds = pointKindsFor;
  registerRobotSwapRebinder();
  registerWorkObjectHomeEditors();
  clearProblem('robot-tools-loading');
  let menu = menus.get(viewer);
  if (!menu) { menu = installRobotHoverMenu(viewer, createRobotPointToolbar); menus.set(viewer, menu); }
  pointEditorDocument.refusal = robotPointDocumentRefusal;
  // plan-2516: every NEW move of a path point stores its re-solved angles in the same step.
  if (isReleased('robot.pointGizmo')) registerTransformCommitParticipant('IKTarget', ikTargetTransformParticipant(() => viewer.registry));
  robotTools.current?.pointMarkers?.dispose();
  // plan-2404 Phase 2c (C3/K6): the follower handover decisions sit on their own stateless seam (also a DES restore
  // installs it), so they outlive a deactivation of this feature.
  installFollowerHandover();
  // plan-2585: the one path drawing block in its slot (stateless, idempotent; the mechanism planner installs the same).
  robotTools.pathVisual ??= pathVisualFactory;
  installPointGhostSlot();
  // plan-2585: IKPath.Role = Sample - Role write rule (shared field write path) and the session action.
  registerIkPathRoleWriteRule();
  registerIkPathSampleAction();
  let solutions = solutionMenus.get(viewer);
  if (!solutions) { solutions = new RobotSolutionMenuRuntime(viewer); solutionMenus.set(viewer, solutions); }
  const solutionMenu = solutions;
  const sample = createSamplePort(() => viewer.registry ?? null);
  robotTools.current = {
    pointNames: createRobotPointNames,
    coupled: coupledPathPort,
    pointDisplayWorld,
    pointAuthorWorld,
    pointDisplayRail,
    sample,
    pointMarkers: new RobotPointMarkers(viewer, () => viewer.cancelLongPress()),
    pointTriads: new RobotPointTriads({
      registry: () => viewer.registry ?? null,
      selected: () => viewer.selectionManager?.primaryNode ?? null,
      sampleInactive: path => sample.state(path) === 'inactive',
    }),
    documentRefusal: () => pointEditorDocument.refusal(), touched: menu.touch, drag: menu.drag, runRefusal: robotRunRefusal, removeRefusal: robotRemoveRefusal,
    follower: followerInputAuthority,
    invalidate: invalidateRobotAuthority,
    selection: (...args) => { clearProblem('robot-tools-loading'); return pointEditorSelection(...args); },
    hoverCandidate: (...args) => isReleased('robot.pointGizmo') ? pointHoverCandidate(...args) : null,
    release: releasePointEditor,
    refusal: pointEditorRefusal, editRefusal: pointEditorEditRefusal, displayRefusal: robotPointDisplayRefusal, motionRefusal: pointEditorMotionRefusal, frame: pointEditorFrame, pathStart: path => {
      if (path.robot && robotManualMotionOf(path.robot)?.kind === 'Jog') stopRobotManualMotion(path.robot);
      const reason = startRobotPath(path); if (!reason) menu.used(path); return reason;
    }, pathClaim: path => {
      const robot = path.robot; if (!robot) return;
      if (robotManualMotionOf(robot)?.kind === 'Jog') stopRobotManualMotion(robot);
      const owner = editorOwnerOf(robot); if (owner && axesOf(owner)?.size) yieldRobotPointEditor(robot);
    }, pathReset: resetRobotPath,
    // plan-2404 Phase 2c (K1, R2-1): the motion lifecycle, stateless; its state lives on drives and followers.
    pathMotion: setPathMotion, retireRobotMotion,
    groupEnable: yieldRobotPointEditor,
    groupChanged: robot => { stepRobotManualMotions(null); yieldRobotPointEditor(robot); },
    removed: robot => { solutionMenu.remove(robot); stopRobotManualMotion(robot); removeRobotPointEditor(robot); if (viewer.registry) clearRobotPositionFollowerWarning(viewer.registry, robot); },
    values: pointValues, setValue: setPointValue, fieldName: pointFieldName, pointConfigurations, solvePointGesture, commitPointEdit, commitPointPose,
    pointEditSession: createPointEditSession,
    pushState: pushPointEditState,
    persistField(nodePath, field, value, prev, allow) {
      if (pointEditorDocument.refusal() || !allow()) return;
      const writer = robotDocumentWriter(viewer);
      if (!writer) return;
      void writer.withTransaction('Edit path point', async () => {
        if (pointEditorDocument.refusal() || !allow()) return;
        await writer.setField(nodePath, 'IKTarget', field, value, prev);
      });
    },
    async command(id, args, allow) {
      const writer = robotDocumentWriter(viewer), captured = commandRegistry.captureContext(viewer);
      const refusal = pointEditorDocument.refusal();
      if (refusal || !allow() || (!writer && !['ik.target.set', 'ik.target.solve', 'ik.target.setInterpolation'].includes(id))) return { ok: false, kind: 'disabled', reason: refusal ?? 'The point is no longer editable' };
      const run = async () => {
        const { runCommandStep } = await import('../plugins/mcp-bridge/rv-mcp-command-tools');
        if ((writer && !writer.isCurrent()) || !allow()) return { ok: false as const, kind: 'stale', reason: 'Document or point changed' };
        return (await runCommandStep({ command: id, args, viewer, captured, doc: writer?.document, includePendingCommands: false })).result;
      };
      return writer ? trackDocumentCommand(writer.document, run) : run();
    },
    persist: (...args) => persistPointPose(...args, viewer),
    // plan-2516 Phase 3: the point editor on the shared TransformGizmo (lazy with this feature).
    pointGizmo: createRobotPointGizmo,
    previewPointSolution: (robot, angles, railMm) => solutionMenu.show(robot, angles, railMm),
    solutionGhost: scene => new RVRobotGhost(scene, viewer.bakeRegistry, viewer.registry ?? undefined),
    busyPointPreview, busyPointFrame, showBusyPoint, clearBusyPoint, pointEditActive, pushEditState,
  };
  if (!viewer.getPlugin('robot-motion-runtime')) viewer.use(new RobotMotionRuntime(menu, robotExportWindowFor(viewer), () => watchRobotSwapReachability(viewer), () => viewer.registry ?? null, solutionMenu), 'core');
  // Discovery and synchronous gates need no MCP tool body before bake.
  // Point editing also serves embedded/live viewers without a UI registry.
  for (const d of robotPathCommandDescriptors()) {
    if (!commandRegistry.get(d.id)) commandRegistry.register(d);
  }
  if (viewer.uiRegistry) {
    if (!commandRegistry.get('ik.robot.stop')) commandRegistry.register(robotStopDescriptor());
    for (const d of [...robotQuickDescriptors(), ...robotPathCommandDescriptors()]) {
      if (!commandRegistry.get(d.id)) commandRegistry.register(d);
    }
    if (!commandRegistry.get('ik.path.check')) commandRegistry.register(robotReachCheckDescriptor());
    if (!commandRegistry.get('ik.path.selectFirstProblem')) commandRegistry.register(robotSelectFirstProblemDescriptor());
    return commandRegistry.preload(['ik.robot.teach', 'ik.robot.goTo', 'ik.robot.stop', 'ik.robot.jog',
      'ik.robot.configurations', 'ik.robot.previewConfiguration', 'ik.robot.switchConfiguration']);
  }
}
