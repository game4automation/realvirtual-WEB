// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { robotGizmoRotation, subscribeRobotGizmoRotation } from '../engine/rv-robot-gizmo-session';
import { isReleased } from '../rv-release-gate';
import { isAssetSocket } from '../engine/rv-asset-socket';
import { selectorOfferRefusal } from './library-selector-open-command';
import { AddLocationAlt, MyLocation, Rotate90DegreesCcw, PlayArrow, Stop, Home, NearMe, RemoveCircleOutline, OpenWith, Code, Traffic, Memory, SwapHoriz } from '@mui/icons-material';
import type { RVViewer } from '../rv-viewer';
import type { Object3D } from 'three';
import type { RVIKPath } from '../engine/rv-ik-path';
import type { createRobotPointToolbar } from './robot-point-toolbar';
import type { HoverMenuContext, HoverMenuEntry } from './hover-menu-registry';
import { hoverMenuFor } from './hover-menu-registry';
import { getHoverMenuPlacement, registerHoverMenu } from './register-hover-menu';
import { commandRegistry } from './rv-command-registry';
import { popoverStore } from './popover-store';
import { ikEditStore } from './ik-edit-store';
import { robotHoverContextOf, type RobotHoverContext } from '../engine/rv-robot-hover-context';
import { robotMotionPaths } from '../engine/rv-robot-motion-authority';
import { robotActivePaths, SELECT_ROBOT_PATH } from '../engine/rv-robot-active-path';
import { robotManualMotionOf } from '../engine/rv-robot-manual-motion';
import { robotJogOf } from '../engine/rv-robot-jog';
import { pointEditorDocument, robotMotionRefusal, editorOwnerOf, robotPathChainActive } from '../engine/rv-robot-point-editor';
import { getActiveAssetContext, getActiveAssetVersion, subscribeActiveAsset } from '../editor/active-asset-store';
import { getSceneStore } from './scene/scene-store-ref';
import { getActivePersistenceTarget, subscribeEditTarget } from './rv-edit-target';
import { createRobotJogMenu } from './robot-jog-menu';
import type { RvDocument } from '../ops/rv-document';
import { robotReachCacheFor } from '../engine/rv-robot-reach-cache';
import { watchRobotReachCache } from './robot-reach-events';
import { hasStBinding } from './ik-target-bind-st-command';
import { subscribeIKPointBinding } from '../engine/rv-ik-point-binding';
import { robotTools } from '../engine/rv-robot-tools-port';
import type { PlcDrivenRobot } from '../engine/rv-robot-tools-types';
import { evaluateVisibilityRule, getActiveContexts, getUIElementRule, type UIVisibilityRule } from './ui-context-store';
import { modeContext } from '../rv-mode-manager';
import { robotProgramParent, nextRobotProgramName } from './robot-program-target';
import { ensureComponentCreateViaCommand } from './rv-component-create-via';
import { robotExportWindowFor } from './robot-export-window-store';

/** The PLC editor window's own rule (plc-plugin overlay entry): authoring, so never in the Viewer. */
const PLC_EDITOR_PANEL = 'plc-editor-panel';
const PLC_EDITOR_PANEL_RULE: UIVisibilityRule = { hiddenIn: [modeContext('viewer')] };
/** "Open ST program" is offered only where the PLC editor window can become visible. */
const plcEditorVisible = () =>
  evaluateVisibilityRule(getUIElementRule(PLC_EDITOR_PANEL) ?? PLC_EDITOR_PANEL_RULE, getActiveContexts(), PLC_EDITOR_PANEL);

/** Only the lazy feature owns menu registration and its state refresh. */
export function installRobotHoverMenu(viewer: RVViewer, pointToolbar: typeof createRobotPointToolbar) {
  const registry = hoverMenuFor(viewer), dragging = new Set<object>();
  const reach = robotReachCacheFor(viewer);
  let reachEvents: ReturnType<typeof watchRobotReachCache> | undefined;
  let dispose: (() => void) | undefined, offHover: (() => void) | undefined, offBinding: (() => void) | undefined, offSelection: (() => void) | undefined;
  let offCreate: (() => void) | undefined, offRotation: (() => void) | undefined;
  let offCommand: (() => void) | undefined;
  let offExport: (() => void) | undefined;
  let offPopover: (() => void) | undefined, offPoint: (() => void) | undefined;
  let observed: RobotHoverContext | null = null;
  let selected: RobotHoverContext[] = [];
  const hoverObserved: RobotHoverContext[] = [];
  let refreshContexts: RobotHoverContext[] = [];
  const updateRefreshContexts = () => {
    refreshContexts = [...new Map([...selected, ...hoverObserved].map(c => [c.robot, c])).values()];
    const nodes = new Set(refreshContexts.map(c => c.robot.node));
    for (const node of refreshStates.keys()) if (!nodes.has(node)) refreshStates.delete(node);
  };
  const refreshStates = new Map<Object3D, {
    motion: unknown; running: boolean; reason: string | undefined; save: string | undefined; asset: number; mode: unknown;
  }>();
  const observeSelection = () => {
    selected = getHoverMenuPlacement() === 'bottom' && viewer.registry ? (viewer.selectionManager?.getSnapshot?.().nodes ?? [])
      .map(node => robotHoverContextOf(viewer.registry!, { node }, undefined, viewer))
      .filter((value): value is RobotHoverContext => value !== null) : [];
    updateRefreshContexts();
    // The bottom bar subscribes to selection directly. Changing observation
    // targets is not a menu-state change, and the anchored menu follows hover only.
  };
  let cachedNode: Object3D | undefined, cachedRegistry: RVViewer['registry'], cachedRevision = -1;
  let cached: RobotHoverContext | null = null, activePath: RVIKPath | undefined, removePath: RVIKPath | undefined;
  let paths: readonly RVIKPath[] = [];
  let plc: PlcDrivenRobot | null = null;
  let document: RvDocument | undefined, offDocument: (() => void) | undefined;
  const unobserveDocument = () => { offDocument?.(); offDocument = undefined; document = undefined; };
  const context = (ctx: HoverMenuContext) => {
    if (ctx.viewer !== viewer || dragging.size || !viewer.registry) return null;
    const asset = getActiveAssetContext();
    const nextDocument = asset?.viewer === viewer ? asset.doc.document : getSceneStore()?.document;
    if (nextDocument !== document) {
      unobserveDocument(); document = nextDocument; cachedRevision = -1;
      reachEvents?.observeDocument();
      // Scene commands commit through the op stream without an inspector field
      // event. Observe completed transactions and undo/redo, never partial edits.
      offDocument = document?.attachCommitHook(() => registry.changed());
    }
    const node = ctx.contentNode ?? ctx.node, revision = registry.getSnapshot();
    if (node !== cachedNode || viewer.registry !== cachedRegistry || revision !== cachedRevision) {
      cachedNode = node; cachedRegistry = viewer.registry; cachedRevision = revision;
      // Resolve context, active path and membership from one registry snapshot.
      let allPaths: { instance: RVIKPath }[] | undefined;
      const pathSnapshot = () => allPaths ??= viewer.registry!.getAll<RVIKPath>('IKPath');
      cached = robotHoverContextOf(viewer.registry, ctx, pathSnapshot, viewer);
      paths = cached ? pathSnapshot().map(p => p.instance).filter(p => p.robot === cached!.robot) : [];
      activePath = cached ? robotActivePaths(viewer.registry).resolve(cached.robot, paths).path : undefined;
      const members = cached?.point ? paths.filter(p => p.targets.includes(cached!.point!)) : [];
      removePath = members.length === 1 ? members[0] : activePath && members.includes(activePath) ? activePath : undefined;
      // Static MotionGroup configuration (plan-2524), read from the same registry snapshot as the paths.
      plc = cached ? robotTools.group?.configuredFor?.(cached.robot, viewer.registry) ?? null : null;
    }
    return cached;
  };
  const active = (ctx: HoverMenuContext) => {
    const c = context(ctx);
    return c ? activePath : undefined;
  };
  const robotPath = (ctx: HoverMenuContext) => {
    const c = context(ctx); return c && viewer.registry?.getPathForNode(c.robot.node);
  };
  const selectorAddress = (ctx: HoverMenuContext) => {
    let socket = context(ctx)?.robot.node.parent;
    while (socket && !isAssetSocket(socket)) socket = socket.parent;
    const address = socket && viewer.registry?.getAddressForNode(socket);
    if (address && !selectorOfferRefusal(viewer, address)) return address;
  };
  const pathPath = (ctx: HoverMenuContext) => {
    const p = active(ctx); return p && viewer.registry?.getPathForNode(p.node);
  };
  // A path may be beside its robot in the hierarchy. Its export always targets
  // that path occurrence, independently of the robot's currently active path.
  const hoveredPath = (ctx: HoverMenuContext) => viewer.registry?.componentOn<RVIKPath>(ctx.contentNode ?? ctx.node, 'IKPath');
  const exportPath = (ctx: HoverMenuContext) => hoveredPath(ctx) ?? active(ctx);
  const jogMenu = createRobotJogMenu(viewer, ctx => ({ robotPath: robotPath(ctx), pathPath: pathPath(ctx) }));
  let disposeJog: (() => void) | undefined;
  let offJog: (() => void) | undefined, offAsset: (() => void) | undefined, offEdit: (() => void) | undefined;
  const running = (ctx: HoverMenuContext) => {
    const c = context(ctx); return !!c && (!!robotManualMotionOf(c.robot) || robotPathChainActive(c.robot) || paths.some(p => p.PathIsActive));
  };
  const stopLabel = (ctx: HoverMenuContext) => {
    if (context(ctx)) {
      for (let i = 0; i < paths.length; i++) {
        if (paths[i].PathIsActive) return `Stop ${paths[i].node.name}`;
      }
    }
    return 'Stop robot';
  };
  const robotOnly = (ctx: HoverMenuContext) => { const c = context(ctx); return !!c && !c.point && !c.candidate; };
  /** A MotionGroup drives this robot: path actions do nothing there, so they are not offered. */
  const plcDriven = (ctx: HoverMenuContext) => !!context(ctx) && !!plc;
  const pathRobotOnly = (ctx: HoverMenuContext) => robotOnly(ctx) && !plcDriven(ctx);
  const pointOnly = (ctx: HoverMenuContext) => !!context(ctx)?.point;
  const singlePoint = (ctx: HoverMenuContext) => pointOnly(ctx) && (viewer.selectionManager?.getSnapshot().nodes.length ?? 0) <= 1;
  const toolbarPoint = (ctx: HoverMenuContext) => isReleased('robot.pointToolbar') && (singlePoint(ctx) || !!context(ctx)?.candidate);
  const pointAction = (ctx: HoverMenuContext) => isReleased('robot.pointToolbar') ? singlePoint(ctx) : pointOnly(ctx);
  const editable = () => !pointEditorDocument.refusal();
  const reachProblem = (ctx: HoverMenuContext) => {
    const state = reach.read(active(ctx)).state; return state === 'warn' || state === 'error';
  };
  const reachLabel = (ctx: HoverMenuContext) => {
    const path = active(ctx), entry = reach.read(path);
    if (reach.isChecking(path)) return 'Reachability: Checking...';
    const state = entry.state === 'stale' ? 'unknown' : entry.state;
    if (state === 'ok' && entry.collisionChecked === false) return 'Reachability: ok (collision not checked)';
    if (state === 'ok' && entry.collisionChecked === 'partial') return 'Reachability: ok (collision partly checked)';
    return `Reachability: ${state}${entry.reason && state !== 'unknown' ? ` (${entry.reason})` : ''}`;
  };
  const removeArgs = (ctx: HoverMenuContext) => {
    const c = context(ctx), path = removePath;
    // Use a raw reference index, so removing membership never deletes a shared scene node.
    const refs: unknown[] = path?.node.userData.realvirtual?.IKPath?.Path ?? [];
    const index = c?.point && path && viewer.registry ? refs.findIndex(ref => {
      const result = viewer.registry!.resolveRef(path.node, ref as Parameters<NonNullable<RVViewer['registry']>['resolveRef']>[1]);
      return result.status === 'resolved' && result.node === c.point!.node;
    }) : -1;
    return { robotPath: robotPath(ctx), pathPath: path && viewer.registry?.getPathForNode(path.node), index, keepNode: true };
  };
  const newPathArgs = (ctx: HoverMenuContext) => {
    const c = context(ctx)!, registry = viewer.registry!;
    const { parent, parentPath } = robotProgramParent(registry, c.robot);
    return { robotPath: registry.getAddressForNode(c.robot.node), parentPath, name: nextRobotProgramName(parent),
      loopPath: false, speedOverride: 1 };
  };
  const entries: HoverMenuEntry[] = [
    { id: 'change-robot', label: 'Change robot…', icon: SwapHoriz, order: 80, group: 'setup',
      appliesTo: ctx => robotOnly(ctx) && !!selectorAddress(ctx), showDisabled: () => true,
      command: { id: 'librarySelector.open', args: ctx => ({ node: selectorAddress(ctx) }) } },
    { id: 'new-path', label: 'New path', icon: AddLocationAlt, order: 45, group: 'program',
      appliesTo: ctx => pathRobotOnly(ctx) && editable(),
      command: { id: 'ik.path.create', args: newPathArgs } },
    { id: 'teach', label: ctx => active(ctx) ? `Teach point — ${active(ctx)!.node.name}` : 'Teach point', icon: MyLocation,
      tooltip: 'Teach: add the current robot pose as a new point', shortLabel: 'Teach', shortcut: 'T', order: 50, group: 'program', appliesTo: ctx => robotOnly(ctx) && editable(),
      command: { id: 'ik.robot.teach', args: ctx => ({ robotPath: robotPath(ctx), pathPath: pathPath(ctx) }) } },
    { id: 'run', label: ctx => active(ctx) ? `Run ${active(ctx)!.node.name}` : 'Run path', icon: PlayArrow,
      shortLabel: 'Run', shortcut: 'R', order: 10, group: 'motion', primary: true, appliesTo: ctx => pathRobotOnly(ctx) && (!running(ctx) || !!robotJogOf(context(ctx)!.robot)),
      showDisabled: ctx => ctx.viewer.isSimulationPaused,
      command: { id: 'ik.path.run', args: ctx => ({ robotPath: robotPath(ctx), pathPath: pathPath(ctx) }) } },
    { id: 'stop', label: stopLabel, icon: Stop,
      shortLabel: 'Stop', shortcut: 'S', order: 10, group: 'motion', primary: true, appliesTo: ctx => robotOnly(ctx) && running(ctx), state: () => 'active',
      command: { id: 'ik.robot.stop', args: ctx => ({ robotPath: robotPath(ctx) }) } },
    { id: 'home', label: 'Home', shortLabel: 'Home', shortcut: 'O', icon: Home, order: 20, group: 'motion', appliesTo: robotOnly,
      command: { id: 'ik.robot.goTo', args: ctx => ({ robotPath: robotPath(ctx), home: true }) } },
    { id: 'rotate', label: 'Rotate', tooltip: 'Rotate: show rotation handles', icon: Rotate90DegreesCcw,
      order: 31, group: 'transform', appliesTo: robotOnly, keepOpen: true, toggle: true,
      state: () => robotGizmoRotation() ? 'active' : 'unknown',
      command: { id: 'ik.robot.toggleRotation', args: () => ({ on: !robotGizmoRotation() }) } },
    { id: 'jog', label: 'Jog', shortLabel: 'Jog', shortcut: 'J', icon: OpenWith, order: 30, group: 'jog', appliesTo: robotOnly,
      state: ctx => robotJogOf(context(ctx)!.robot) ? 'active' : 'unknown',
      showDisabled: ctx => ctx.viewer.isSimulationPaused,
      command: { id: 'ik.robot.jog', args: ctx => ({ robotPath: robotPath(ctx), on: !robotJogOf(context(ctx)!.robot) }) } },
    // Mutually exclusive views of the existing read commands, one stable surface id.
    ...[false, true].map(problem => ({ id: 'reachability', label: reachLabel, icon: Traffic, order: 60, group: 'program',
      shortLabel: 'Reach', shortcut: 'C',
      keepOpen: !problem,
      appliesTo: (ctx: HoverMenuContext) => pathRobotOnly(ctx) && reachProblem(ctx) === problem,
      state: (ctx: HoverMenuContext) => {
        const path = active(ctx), entry = reach.read(path), state = entry.state;
        // Missing or partial collision coverage is neutral, not a warning/problem to navigate to.
        return reach.isChecking(path) ? 'active' as const
          : state === 'stale' || (state === 'ok' && (entry.collisionChecked === false || entry.collisionChecked === 'partial')) ? 'unknown' as const : state;
      },
      // While a check runs the readout stays visible, greyed (state 'active'); without a path it hides.
      disabledReason: (ctx: HoverMenuContext) => !active(ctx) ? SELECT_ROBOT_PATH : reach.isChecking(active(ctx)) ? 'Checking...' : undefined,
      command: { id: problem ? 'ik.path.selectFirstProblem' : 'ik.path.check',
        args: (ctx: HoverMenuContext) => ({ pathPath: pathPath(ctx) }) },
    })),
    { id: 'export', label: 'Export program', shortLabel: 'Export', shortcut: 'E', icon: Code, order: 70, group: 'program',
      appliesTo: ctx => !!hoveredPath(ctx)?.robot || pathRobotOnly(ctx),
      toggle: true,
      state: ctx => {
        const path = exportPath(ctx), open = robotExportWindowFor(viewer).getSnapshot();
        return path && open?.pathAddress === viewer.registry?.getAddressForNode(path.node) ? 'active' : 'unknown';
      },
      disabledReason: ctx => exportPath(ctx) ? undefined : SELECT_ROBOT_PATH,
      // The export window's toggle (plan-2578 P4, W3): a second press on the same path closes it.
      command: { id: 'ui.panel.toggle', args: ctx => ({ panelId: 'robot-program-export',
        target: exportPath(ctx) && viewer.registry?.getAddressForNode(exportPath(ctx)!.node) }) } },
    // The PLC program that drives the robot; the PLC panel opener loads exactly this program.
    // The PLC editor's toggle for that program (W3): a second press closes it.
    { id: 'open-st', label: 'Open ST program', icon: Memory, order: 70, group: 'program',
      shortLabel: 'ST program', shortcut: 'P',
      appliesTo: ctx => robotOnly(ctx) && !!plc?.programAddress && plcEditorVisible(),
      command: { id: 'ui.panel.toggle', args: ctx => ({ panelId: 'plc-editor', target: context(ctx) ? plc?.programAddress : undefined }) } },
    { id: 'move', label: 'Move robot here', shortLabel: 'Move here', shortcut: 'M', icon: NearMe, order: 10, group: 'motion', primary: true, appliesTo: pointAction,
      command: { id: 'ik.robot.goTo', args: ctx => ({ robotPath: robotPath(ctx), targetPath: viewer.registry?.getPathForNode(context(ctx)!.point!.node) }) } },
    ...pointToolbar(viewer, context, ctx => { context(ctx); return removePath; }, toolbarPoint),
    { id: 'remove', label: () => isReleased('robot.pointToolbar') ? 'Delete' : 'Remove from path', icon: RemoveCircleOutline, order: 20, group: 'program',
      shortLabel: () => isReleased('robot.pointToolbar') ? 'Delete' : 'Remove', shortcut: 'X',
      appliesTo: ctx => pointOnly(ctx) && editable(), command: { id: 'ik.target.remove', args: removeArgs } },
    { id: 'open-st', label: 'Open ST binding', icon: Code, order: 30, group: 'program',
      appliesTo: ctx => isReleased('robot.pointBinding') && getActivePersistenceTarget() !== 'asset' && pointAction(ctx) && hasStBinding(context(ctx)!.point!.node),
      command: { id: 'ik.target.openStBinding', args: ctx => ({ target: viewer.registry?.getAddressForNode(context(ctx)!.point!.node) }) } },
  ];
  /** Names the robot (or point) and its active path, so a hidden Run explains itself. */
  const title = (ctx: HoverMenuContext) => {
    const direct = hoveredPath(ctx);
    if (direct?.robot) return `${direct.robot.node.name} · ${direct.node.name}`;
    const c = context(ctx);
    if (!c) return undefined;
    if (c.candidate) return `${c.candidate.adapter.label(c.candidate.node)} ? ${c.robot.node.name}`;
    if (c.point) return `${c.point.node.name} · ${c.robot.node.name}`;
    // The reason Teach and the path actions are not offered, since a hidden entry cannot say it.
    if (plc) return `${c.robot.node.name} · Driven by PLC (${plc.groupName} / ${plc.programAddress ? plc.programName ?? 'program' : 'program unbound'})`;
    const path = active(ctx);
    return `${c.robot.node.name} · ${path ? path.node.name : 'no path'}`;
  };
  const lifecycle = {
    start() {
      if (dispose || !viewer.uiRegistry) return;
      // Planner hover works without the MCP plugin or the editor. Reuse its existing lazy descriptor.
      offCreate = ensureComponentCreateViaCommand('ik.path.create');
      offBinding = subscribeIKPointBinding(registry.changed);
      offRotation = subscribeRobotGizmoRotation(registry.changed);
      const offKinds = robotTools.pointKinds?.(viewer).subscribe(registry.changed);
      const offRotationOnly = offRotation; offRotation = () => { offRotationOnly(); offKinds?.(); };
      offExport = robotExportWindowFor(viewer).subscribe(registry.changed);
      offPopover = popoverStore.subscribe(registry.changed);
      let activePoint = ikEditStore.getSnapshot()?.path;
      offPoint = ikEditStore.subscribe(() => {
        const next = ikEditStore.getSnapshot()?.path;
        if (next !== activePoint) { activePoint = next; registry.changed(); }
      });
      // Live viewers have no document commit hook. Completed point commands
      // still invalidate configuration indices before the next toolbar click.
      offCommand = commandRegistry.onExecuted(event => {
        if (event.id.startsWith('ik.target.') || event.id.startsWith('motion.target.')) registry.changed();
      });
      offSelection = viewer.selectionManager?.subscribe?.(observeSelection);
      if (viewer.selectionManager) observeSelection();
      reachEvents = watchRobotReachCache(viewer, registry.changed);
      dispose = registerHoverMenu(viewer, 'robot-quick-program', entries, { title,
        identity: ctx => {
          const direct = hoveredPath(ctx);
          if (direct?.robot) return { name: direct.node.name, kind: 'Path' };
          const c = context(ctx);
          return c ? { name: (c.candidate ?? c.point ?? c.robot).node.name, kind: c.candidate ? c.candidate.adapter.kind : c.point ? 'Path point' : plc ? 'Robot (PLC)' : 'Robot (IK)' } : undefined;
        },
        anchor: ctx => { const c = context(ctx); return hoveredPath(ctx)?.node ?? (c ? (c.candidate ?? c.point ?? c.robot).node : undefined); } });
      disposeJog = registerHoverMenu(viewer, 'robot-jog', jogMenu.entries, jogMenu.options);
      offJog = registry.subscribe(jogMenu.sync);
      offAsset = subscribeActiveAsset(jogMenu.clear);
      offEdit = subscribeEditTarget(jogMenu.clear);
      offHover = viewer.on('object-hover', data => {
        if (!data) unobserveDocument();
        observed = data ? context({ ...data, viewer }) : null;
        hoverObserved.length = 0;
        if (observed) hoverObserved.push(observed);
        updateRefreshContexts();
      });
      void commandRegistry.preload(['ik.robot.teach', 'ik.robot.goTo', 'ik.robot.jog', 'ik.target.openStBinding']);
    },
    drag(owner: object, active: boolean) { if (active) dragging.add(owner); else dragging.delete(owner); registry.suppress(owner, active); },
    touch(node: Object3D) { if (viewer.registry && robotActivePaths(viewer.registry).touch(viewer.registry, node)) registry.changed(); },
    used(path: RVIKPath) { if (viewer.registry && robotActivePaths(viewer.registry).used(path)) registry.changed(); },
    invalidate() { registry.changed(); },
    refresh() {
      if (!dispose || !viewer.registry) return;
      // Resolve selection ownership on changes, never on the per-frame refresh path.
      // Hover remains an observed source too, so the anchored placement keeps refreshing.
      for (const c of refreshContexts) {
        if (viewer.registry.getPathForNode(c.robot.node) == null) continue;
        const motion = robotManualMotionOf(c.robot), paths = robotMotionPaths(c.robot);
        let running = false;
        for (let i = 0; i < paths.length; i++) if (paths[i].PathIsActive) { running = true; break; }
        const reason = robotMotionRefusal(c.robot, editorOwnerOf(c.robot)), save = pointEditorDocument.refusal();
        const asset = getActiveAssetVersion(), mode = viewer.modes?.activeMode;
        const last = refreshStates.get(c.robot.node);
        if (!last || motion !== last.motion || running !== last.running || reason !== last.reason
          || save !== last.save || asset !== last.asset || mode !== last.mode) {
          refreshStates.set(c.robot.node, { motion, running, reason, save, asset, mode });
          registry.changed();
        }
      }
    },
    clear() {
      jogMenu.clear();
      reach.clear();
      unobserveDocument();
      if (viewer.registry) robotActivePaths(viewer.registry).clear();
      observed = null; selected = []; hoverObserved.length = 0; refreshContexts = []; refreshStates.clear();
      cached = null; cachedNode = undefined; cachedRegistry = null; cachedRevision = -1;
      paths = []; activePath = undefined; removePath = undefined; plc = null;
      for (const owner of dragging) registry.suppress(owner, false);
      dragging.clear(); registry.changed();
    },
    stop() { offRotation?.(); offRotation = undefined; offCreate?.(); offCreate = undefined; offJog?.(); offJog = undefined; offAsset?.(); offAsset = undefined; offEdit?.(); offEdit = undefined;
      offPopover?.(); offPopover = undefined; offPoint?.(); offPoint = undefined;
      jogMenu.clear(); disposeJog?.(); disposeJog = undefined; offCommand?.(); offCommand = undefined;
      offExport?.(); offExport = undefined;
      offSelection?.(); offSelection = undefined; offBinding?.(); offBinding = undefined; reachEvents?.dispose(); reachEvents = undefined; dispose?.(); dispose = undefined; offHover?.(); offHover = undefined; lifecycle.clear(); },
  };
  return lifecycle;
}
