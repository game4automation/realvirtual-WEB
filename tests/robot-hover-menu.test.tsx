// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { Object.defineProperty(globalThis, '__RV_RELEASED_GATES__', { value: ['robot.pointBinding'], configurable: true, writable: true }); });
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { MyLocation } from '@mui/icons-material';
import { robotHoverWorld } from './helpers/robot-hover-world';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { ObjectHoverState } from '../src/hooks/use-hover';
import HoverMenuLayer from '../src/core/hmi/HoverMenuLayer';
import ContextToolbar from '../src/core/hmi/ContextToolbar';
import { getHmiVisible, useHmiToggleShortcut } from '../src/core/hmi/hmi-visibility-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { createIkCommandDescriptors, McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { robotReachCacheFor, type RobotReachResult } from '../src/core/engine/rv-robot-reach-cache';
import { pointEditorDocument, robotPathChainActive, startRobotPath } from '../src/core/engine/rv-robot-point-editor';
import { robotActivePaths } from '../src/core/engine/rv-robot-active-path';
import { beginRobotManualMotion, robotManualMotionOf } from '../src/core/engine/rv-robot-manual-motion';
import { axisOwner, claimAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { resetDynamicContexts } from '../src/core/hmi/ui-context-store';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { robotGizmoRotation, setRobotGizmoRotation } from '../src/core/engine/rv-robot-gizmo-session';
import { createRobotPointGizmo } from '../src/core/engine/rv-robot-point-gizmo';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import { cloneOwnContent, sanitizeUserDataForExport } from '../src/core/editor/rv-asset-glb-export';
import { TransformGizmo } from '../src/core/engine/rv-transform-gizmo';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import { findPlannerSelectableAncestor } from '../src/plugins/layout-planner/layout-predicates';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';
import { stepRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { robotExportWindowFor } from '../src/core/hmi/robot-export-window-store';
import { USER_PAUSE_REASON } from '../src/core/engine/rv-constants';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import type { PlcDrivenRobot } from '../src/core/engine/rv-robot-tools-types';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { activateContext } from '../src/core/hmi/ui-context-store';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { plcDrivenTeachRefusal } from '../src/core/hmi/robot-teach';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { McpCommandTools, runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { popoverStore } from '../src/core/hmi/popover-store';
import { TOOL_BUTTON_SURFACE_SX, TOOL_PANEL_SURFACE_SX } from '../src/core/hmi/tool-button-surface';
import { FIELD_BG, PANEL_SURFACE } from '../src/core/hmi/shared-sx';
import '../src/core/hmi/IKTargetQuickEdit';

let hovered: ObjectHoverState | null = null;
vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => hovered }));
const disposers: Array<() => void> = [];
beforeEach(() => { setRobotGizmoRotation(false); vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointBinding']); hovered = null; resetDynamicContexts(); setOverlayVisible('tooltips', true); });
afterEach(() => { cleanup(); setRobotGizmoRotation(false); disposers.splice(0).reverse().forEach(f => f()); releaseAllAxes(); setActiveEditTarget(null); setSceneStore(null as unknown as SceneStore); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function fixture(kind: 'hmi' | 'planner' | 'nested' = 'hmi') {
  const world = await robotHoverWorld(kind), { viewer } = world; disposers.push(world.h.dispose);
  const store = new SceneStore(viewer); setSceneStore(store); disposers.push(() => store.dispose());
  for (const d of createIkCommandDescriptors()) disposers.push(commandRegistry.register(d));
  ensureUiPanelCommandsRegistered();
  await commandRegistry.preload(['ik.path.create', 'ik.robot.teach', 'ik.robot.goTo', 'ik.robot.jog', 'ik.robot.stop', 'ik.path.run', 'ik.target.remove', 'ui.panel.open', 'ui.panel.toggle']);
  pointEditorDocument.refusal = () => undefined;
  viewer.setSimulationPaused('nested-fixture', false);
  const robot = world.robots[0], path = robot.getPaths()[0], point = path.targets[0], registry = viewer.registry!;
  const hover = (contentNode = robot.node) => {
    const node = kind === 'hmi' ? contentNode : findPlannerSelectableAncestor(contentNode)!;
    hovered = { node, contentNode, nodeType: contentNode === point.node ? 'IKTarget' : 'RobotIK', nodePath: registry.getPathForNode(node)!,
      pointer: { x: 180, y: 260 }, mesh: contentNode, hitPoint: null };
    viewer.emit('object-hover', hovered);
  };
  const view = () => <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}><HoverMenuLayer viewer={viewer} /></RVViewerProvider></ThemeProvider>;
  return { ...world, store, robot, path, point, registry, hover, view };
}

describe('robot hover commands', () => {
  it('runs Home from its advertised shortcut with the global HMI toggle mounted', async () => {
    const f = await fixture(); f.hover();
    const robotPath = f.registry.getPathForNode(f.robot.node)!;
    f.viewer.selectionManager.select(robotPath);
    function Toolbar() {
      useHmiToggleShortcut();
      return <ContextToolbar viewer={f.viewer} />;
    }
    render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><Toolbar /></RVViewerProvider></ThemeProvider>);
    const home = await screen.findByRole('button', { name: 'Home' });
    const key = home.getAttribute('aria-keyshortcuts');
    expect(key).toBe('O');
    const visible = getHmiVisible();
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: undefined });
    fireEvent.keyDown(document, { key: key!.toLowerCase() });
    expect(execute).toHaveBeenCalledWith('ik.robot.goTo', { robotPath, home: true }, expect.objectContaining({ viewer: f.viewer }));
    expect(getHmiVisible()).toBe(visible);
  }, 180_000);

  it.each([['anchored', HoverMenuLayer], ['bottom', ContextToolbar]] as const)('%s robot Rotate reflects command and button changes', async (_placement, Host) => {
    const f = await fixture(); f.hover();
    if (Host === ContextToolbar) f.viewer.selectionManager.select(f.registry.getPathForNode(f.robot.node)!);
    render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><Host viewer={f.viewer} /></RVViewerProvider></ThemeProvider>);
    const button = await screen.findByRole('button', { name: 'Rotate' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    const execute = vi.spyOn(commandRegistry, 'execute');
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'));
    expect(execute).toHaveBeenCalledWith('ik.robot.toggleRotation', { on: true }, expect.objectContaining({ origin: 'ui' }));
    await act(async () => { await commandRegistry.execute('ik.robot.toggleRotation', {}, { viewer: f.viewer, origin: 'mcp' }); });
    expect(button.getAttribute('aria-pressed')).toBe('false'); expect(robotGizmoRotation()).toBe(false);
  }, 180_000);

  it('releases its create command on stop and registers it again on start', async () => {
    const world = await robotHoverWorld('planner'); disposers.push(world.h.dispose);
    const runtime = world.viewer.getPlugin('robot-motion-runtime')!;
    const first = commandRegistry.get('ik.path.create');
    expect(first?.eagerImpl).toBeDefined();
    runtime.onDeactivate!(world.viewer);
    expect(commandRegistry.get('ik.path.create')).toBeUndefined();
    runtime.onActivate!(world.viewer);
    const restarted = commandRegistry.get('ik.path.create');
    expect(restarted?.eagerImpl).toBeDefined(); expect(restarted).not.toBe(first);
    // A later MCP registration owns its generation; stopping hover cannot remove it.
    const mcp = createIkCommandDescriptors().find(d => d.id === 'ik.path.create')!;
    disposers.push(commandRegistry.register(mcp));
    runtime.onDeactivate!(world.viewer); expect(commandRegistry.get('ik.path.create')).toBe(mcp);
    runtime.onActivate!(world.viewer); expect(commandRegistry.get('ik.path.create')).toBe(mcp);
  }, 180_000);
  it('keeps the richer MCP create descriptor when MCP registers before hover starts', async () => {
    const mcp = createIkCommandDescriptors().find(d => d.id === 'ik.path.create')!;
    disposers.push(commandRegistry.register(mcp));
    const world = await robotHoverWorld('planner'); disposers.push(world.h.dispose);
    const runtime = world.viewer.getPlugin('robot-motion-runtime')!;
    expect(commandRegistry.get('ik.path.create')).toBe(mcp);
    runtime.onDeactivate!(world.viewer); expect(commandRegistry.get('ik.path.create')).toBe(mcp);
    runtime.onActivate!(world.viewer); expect(commandRegistry.get('ik.path.create')).toBe(mcp);
  }, 180_000);
  it('offers Open ST binding only on a bound point', async () => {
    const f = await fixture(); f.hover(f.point.node);
    const offered = () => hoverMenuFor(f.viewer).applicable({ ...hovered!, viewer: f.viewer } as HoverMenuContext).filter(e => e.command.id === 'ik.target.openStBinding');
    expect(offered()).toEqual([]);
    f.point.node.userData.realvirtual.MotionTarget = { Variable: 'P_Pick', Group: null };
    hoverMenuFor(f.viewer).changed();
    expect(offered().map(e => e.label)).toEqual(['Open ST binding']);
    expect(offered()[0].command.args({ ...hovered!, viewer: f.viewer } as HoverMenuContext)).toEqual({ target: f.registry.getAddressForNode(f.point.node) });
    pointEditorDocument.refusal = () => 'The document is not saveable';
    expect(offered().map(e => e.command.id)).toEqual(['ik.target.openStBinding']);
    delete f.point.node.userData.realvirtual.MotionTarget;
    hoverMenuFor(f.viewer).changed(); expect(offered()).toEqual([]);
    pointEditorDocument.refusal = () => undefined;
    f.hover(f.robot.node); expect(offered()).toEqual([]);
  }, 180_000);
  it.each([false, true])('hides ST entries in the asset editor (bound: %s)', async bound => {
    const f = await fixture(); f.hover(f.point.node);
    if (bound) {
      f.point.node.userData.realvirtual.MotionTarget = { Variable: 'P_Existing', Group: null };
      hoverMenuFor(f.viewer).changed();
    }
    const offered = () => hoverMenuFor(f.viewer).applicable({ ...hovered!, viewer: f.viewer } as HoverMenuContext)
      .filter(e => e.command.id === 'ik.target.openStBinding');
    const labels = bound ? ['Open ST binding'] : [];
    expect(offered().map(e => e.label)).toEqual(labels);
    setActiveEditTarget({ available: true, persistsTo: 'asset', setField() {}, unsetField() {},
      async withTransaction(_label, fn) { await fn(); } } satisfies EditTarget);
    hoverMenuFor(f.viewer).changed();
    expect(offered()).toEqual([]);
    setActiveEditTarget(null);
    hoverMenuFor(f.viewer).changed();
    expect(offered().map(e => e.label)).toEqual(labels);
  }, 180_000);
  it.each(['planner', 'nested'] as const)('%s opens existing ST bindings inside placed content, including Descend', async kind => {
    const f = await fixture(kind); f.hover(f.point.node);
    const offered = () => hoverMenuFor(f.viewer).applicable({ ...hovered!, viewer: f.viewer } as HoverMenuContext).filter(e => e.command.id === 'ik.target.openStBinding');
    expect(offered()).toEqual([]);
    f.point.node.userData.realvirtual.MotionTarget = { Variable: 'P_Existing', Group: null };
    hoverMenuFor(f.viewer).changed();
    expect(offered().map(e => e.label)).toEqual(['Open ST binding']);
    expect(offered().map(e => e.command.id)).toEqual(['ik.target.openStBinding']);
    pointEditorDocument.refusal = () => 'The document is not saveable';
    expect(offered().map(e => e.command.id)).toEqual(['ik.target.openStBinding']);
  }, 180_000);
  it('shows paused Jog/Run reasons and hides stopped Home and teaching inside placed content', async () => {
    const f = await fixture('planner');
    await commandRegistry.preload(['ik.robot.jog']);
    expect(f.viewer.isSimulationPaused).toBe(true);
    const pose = f.robot.getAxisDrives().map(d => d.currentPosition), count = f.path.targets.length;
    f.hover(); const ui = render(f.view());
    const robotPath = f.registry.getPathForNode(f.robot.node)!;
    for (const [name, command, args] of [
      ['Home', 'ik.robot.goTo', { robotPath, home: true }],
      [`Run ${f.path.node.name}`, 'ik.path.run', { robotPath, pathPath: f.registry.getPathForNode(f.path.node)! }],
      ['Jog', 'ik.robot.jog', { robotPath, on: true }],
    ] as const) {
      const enabled = commandRegistry.enabled(command, args, f.viewer);
      expect(enabled).not.toBe(true);
      const refusal = enabled !== true ? enabled.reason : '';
      expect(refusal).toContain('Press Play');
      if (command === 'ik.robot.goTo') expect(screen.queryByRole('button', { name })).toBeNull();
      else {
        const button = screen.getByRole('button', { name });
        expect(button.hasAttribute('disabled')).toBe(true);
        expect(button.getAttribute('aria-description')).toBe(refusal);
        if (command === 'ik.robot.jog') expect(refusal).toBe('Press Play to jog the robot.');
        fireEvent.mouseOver(button.parentElement!);
        expect((await screen.findByRole('tooltip')).textContent).toBe(refusal);
        fireEvent.mouseLeave(button.parentElement!);
        await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
      }
      expect(await commandRegistry.execute(command, args, { viewer: f.viewer, origin: 'mcp' }))
        .toMatchObject({ ok: false, reason: refusal });
    }
    expect(screen.queryByRole('button', { name: /Teach point/ })).toBeNull();
    const placementPath = f.registry.getPathForNode(f.viewer.currentModelRoot!.getObjectByName('RobotOne')!)!;
    const reason = `Cannot add nodes inside placed content (${placementPath}). Create it in the project instead.`;
    const teachArgs = { robotPath, pathPath: f.registry.getPathForNode(f.path.node)! };
    expect(commandRegistry.enabled('ik.robot.teach', teachArgs, f.viewer)).toEqual({ reason });
    expect(await commandRegistry.execute('ik.robot.teach', teachArgs, { viewer: f.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, reason });
    expect(f.path.targets).toHaveLength(count);
    expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(pose);
    expect(f.viewer.isSimulationPaused).toBe(true);
    expect(f.store.document.opCount).toBe(0);
    f.hover(f.point.node); ui.rerender(f.view());
    expect(screen.queryByRole('button', { name: 'Move robot here' })).toBeNull();
    expect(robotManualMotionOf(f.robot)).toBeNull();
  }, 180_000);
  it.each(['hmi', 'planner', 'nested'] as const)('%s exposes robot actions and point actions through the same registry', async kind => {
    const f = await fixture(kind); f.hover(); const ui = render(f.view());
    // The registry offers every robot action; the menu shows only what can run now (paused
    // simulation hides motion, placed content hides teaching), so the wiring is read from the registry.
    // Since plan-2459 J1 (2026-11-27), paused Jog/Run stay disabled and expose the command reason.
    const menus = hoverMenuFor(f.viewer);
    const offered = () => menus.applicable({ ...hovered!, viewer: f.viewer } as HoverMenuContext).map(e => [e.label, e.command.id]);
    expect(offered()).toEqual([[`Run ${f.path.node.name}`, 'ik.path.run'], ['Home', 'ik.robot.goTo'], ['Jog', 'ik.robot.jog'], ['Rotate', 'ik.robot.toggleRotation'],
      ['New path', 'ik.path.create'], [`Teach point — ${f.path.node.name}`, 'ik.robot.teach'], ['Reachability: unknown', 'ik.path.check'], ['Export program', 'ui.panel.toggle']]);
    const teachEntry = menus.applicable({ ...hovered!, viewer: f.viewer } as HoverMenuContext).find(e => e.command.id === 'ik.robot.teach')!;
    expect(teachEntry.icon).toBe(MyLocation);
    expect(screen.getByRole('button', { name: 'Reachability: unknown' }).getAttribute('data-state')).toBe('unknown');
    expect(screen.getByRole('button', { name: 'Export program' }).getAttribute('data-rv-command-id')).toBe('ui.panel.toggle');
    f.hover(f.point.node); ui.rerender(f.view());
    expect(offered()).toEqual([['Move robot here', 'ik.robot.goTo'], ['Remove from path', 'ik.target.remove']]);
    expect(screen.queryByRole('button', { name: 'Home' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Export program' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reachability/ })).toBeNull();
  }, 180_000);
  it('opens the export panel for the hovered robot occurrence and its explicit active path', async () => {
    const f = await fixture('nested'); f.hover(); render(f.view());
    const execute = vi.spyOn(commandRegistry, 'execute');
    fireEvent.click(screen.getByRole('button', { name: 'Export program' }));
    expect(execute).toHaveBeenCalledWith('ui.panel.toggle', {
      panelId: 'robot-program-export', target: f.registry.getAddressForNode(f.path.node),
    }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
    await waitFor(() => expect(robotExportWindowFor(f.viewer).getSnapshot()).toMatchObject({
      pathAddress: f.registry.getAddressForNode(f.path.node), robotAddress: f.registry.getAddressForNode(f.robot.node),
    }));
  }, 180_000);
  it.each([['anchored', HoverMenuLayer], ['bottom', ContextToolbar]] as const)('%s exports the path under the pointer or selection', async (_placement, Host) => {
    const f = await fixture('nested');
    // The part target is the path occurrence, even when selection is promoted to its placement.
    f.hover(f.path.node);
    if (Host === ContextToolbar) f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.node)!);
    render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><Host viewer={f.viewer} /></RVViewerProvider></ThemeProvider>);
    const execute = vi.spyOn(commandRegistry, 'execute');
    fireEvent.click(await screen.findByRole('button', { name: 'Export program' }));
    expect(execute).toHaveBeenCalledWith('ui.panel.toggle', {
      panelId: 'robot-program-export', target: f.registry.getAddressForNode(f.path.node),
    }, expect.objectContaining({ origin: 'ui', viewer: f.viewer }));
    await waitFor(() => expect(robotExportWindowFor(f.viewer).getSnapshot()?.pathAddress)
      .toBe(f.registry.getAddressForNode(f.path.node)));
  }, 180_000);
  it('hides export and names the missing path in the title when the robot has no path', async () => {
    const f = await fixture();
    f.path.dispose(); f.registry.unregisterSubtree(f.path.node); f.path.node.removeFromParent();
    robotActivePaths(f.registry).clear(); hoverMenuFor(f.viewer).changed();
    pointEditorDocument.refusal = () => 'The document is not saveable';
    f.hover(); render(f.view());
    expect(screen.queryByRole('button', { name: 'Export program' })).toBeNull();
    expect(screen.getByRole('toolbar', { name: `Object actions: ${f.robot.node.name} · no path` })).not.toBeNull();
  }, 180_000);
  it.each(['planner', 'nested'] as const)('%s teaches Program1 in the project with an occurrence address and moves only that robot', async kind => {
    const world = await robotHoverWorld(kind, false, false), { viewer } = world; disposers.push(world.h.dispose);
    const store = new SceneStore(viewer); setSceneStore(store); disposers.push(() => store.dispose());
    pointEditorDocument.refusal = () => undefined;
    viewer.setSimulationPaused('nested-fixture', false);
    expect(viewer.isSimulationPaused).toBe(true);
    const registry = viewer.registry!, [robot, other] = world.robots, robotPath = registry.getPathForNode(robot.node)!;
    const drives = robot.getAxisDrives(), otherPose = other.getAxisDrives().map(d => d.currentPosition);
    drives.forEach((d, i) => { d.currentPosition = i + 10; d.TargetSpeed = 30; d.UseAcceleration = true; d.Acceleration = 15; d.applyToNode(); });
    const pose = drives.map(d => d.currentPosition);
    const taught = await commandRegistry.execute('ik.robot.teach', { robotPath }, { viewer, origin: 'ui' });
    expect(taught.ok, JSON.stringify(taught)).toBe(true); if (!taught.ok) return;
    const value = taught.value as { pathPath: string; targetPath: string }, path = robot.getPaths()[0];
    expect(path.node.name).toBe('Program1'); expect(path.node.parent).toBe(viewer.currentModelRoot);
    const address = `${kind === 'nested' ? 'cell/' : ''}one#nid-addressed-robot`;
    expect(path.node.userData.realvirtual.IKPath.RobotIK.address).toBe(address);
    expect(registry.getAddressForNode(robot.node)).toBe(address);
    expect(path.targets[0].AxisPos).toEqual(pose);
    expect(path.node.userData.realvirtual.IKPath.Path[0].address).toBe(registry.getAddressForNode(path.targets[0].node));
    expect(store.document.opCount).toBe(1);
    expect(viewer.isSimulationPaused).toBe(true);
    viewer.setSimulationPaused(USER_PAUSE_REASON, false);
    expect(viewer.isSimulationPaused).toBe(false);
    drives.forEach(d => { d.currentPosition = 0; d.applyToNode(); });
    const moved = await commandRegistry.execute('ik.robot.goTo', { robotPath, targetPath: value.targetPath }, { viewer, origin: 'ui' });
    expect(moved.ok, JSON.stringify(moved)).toBe(true); expect(robotManualMotionOf(robot)).not.toBeNull();
    stepRobotManualMotions(.01); expect(drives[0].currentPosition).toBeGreaterThan(0); expect(drives[0].currentPosition).toBeLessThan(pose[0]);
    for (let i = 0; i < 4000 && robotManualMotionOf(robot); i++) stepRobotManualMotions(.01);
    expect(robotManualMotionOf(robot)).toBeNull(); expect(drives.map(d => d.currentPosition)).toEqual(pose);
    expect(other.getAxisDrives().map(d => d.currentPosition)).toEqual(otherPose); expect(other.getPaths()).toHaveLength(0);
    expect(store.document.opCount).toBe(1);
    await store.document.undo(); expect(registry.getNode(value.pathPath)).toBeNull();
    await store.document.redo(); expect(robot.getPaths()[0].targets).toHaveLength(1);
    expect(robot.getPaths()[0].node.userData.realvirtual.IKPath.RobotIK.address).toBe(address);
  }, 180_000);
  it.each(['planner', 'nested'] as const)('%s creates two project programs through New path and teaches into the new active program', async kind => {
    const f = await fixture(kind), { viewer, registry, robot } = f, doc = f.store.document;
    f.hover(); const ui = render(f.view());
    const reopen = () => {
      // Every executed menu action dismisses this hover. Leave and re-enter the
      // robot before asserting its updated labels, just as a user opens it again.
      act(() => { hovered = null; viewer.emit('object-hover', null); }); ui.rerender(f.view());
      act(() => { f.hover(); }); ui.rerender(f.view());
    };
    const address = `${kind === 'nested' ? 'cell/' : ''}one#nid-addressed-robot`;
    const parentPath = registry.getPathForNode(viewer.currentModelRoot!)!;
    const execute = vi.spyOn(commandRegistry, 'execute');
    const args = (name: string) => ({ robotPath: address, parentPath, name, loopPath: false, speedOverride: 1 });
    const create = async (name: string) => {
      const button = screen.getByRole('button', { name: 'New path' });
      expect(button.getAttribute('data-rv-command-id')).toBe('ik.path.create');
      execute.mockClear(); fireEvent.click(button);
      expect(execute).toHaveBeenCalledExactlyOnceWith('ik.path.create', args(name), expect.objectContaining({ viewer, origin: 'ui' }));
      await waitFor(() => expect(robot.getPaths().some(p => p.node.name === name)).toBe(true));
      const path = robot.getPaths().find(p => p.node.name === name)!;
      expect(path.node.parent).toBe(viewer.currentModelRoot);
      expect(path.node.userData.realvirtual.IKPath.RobotIK).toEqual({ type: 'ComponentReference', componentType: 'RobotIK', address });
      expect(path.targets).toHaveLength(0);
      expect(robotActivePaths(registry).resolve(robot).path).toBe(path);
      reopen();
      await screen.findByRole('button', { name: `Teach point — ${name}` });
      return path;
    };
    const originalCount = robot.getPaths().length, first = await create('Program1');
    const firstAddress = registry.getAddressForNode(first.node), firstPath = registry.getPathForNode(first.node)!;
    expect(doc.opCount).toBe(1); expect(doc.canUndo()).toBe(true);
    await act(async () => { await doc.undo(); });
    expect(registry.getNode(firstPath)).toBeNull(); expect(robot.getPaths()).toHaveLength(originalCount);
    expect(doc.canUndo()).toBe(false);
    await act(async () => { await doc.redo(); });
    expect(registry.getAddressForNode(registry.getNode(firstPath)!)).toBe(firstAddress);
    expect(robot.getPaths()).toHaveLength(originalCount + 1); expect(doc.opCount).toBe(1);
    expect(robotActivePaths(registry).resolve(robot).path).toBeUndefined();
    reopen(); expect(await screen.findByRole('button', { name: 'Run path' })).not.toBeNull();
    const second = await create('Program2'), secondPath = registry.getPathForNode(second.node)!;
    expect(robot.getPaths()).toHaveLength(originalCount + 2); expect(doc.opCount).toBe(2);
    const originalTargets = f.path.targets.length;
    fireEvent.click(screen.getByRole('button', { name: 'Teach point — Program2' }));
    await waitFor(() => expect(second.targets).toHaveLength(1));
    expect(f.path.targets).toHaveLength(originalTargets);
    expect(registry.getByPath<RVIKPath>('IKPath', firstPath)!.targets).toHaveLength(0);
    expect(second.targets[0].node.parent).toBe(second.node); expect(doc.opCount).toBe(3);
    await act(async () => { await doc.undo(); });
    expect(second.targets).toHaveLength(0); expect(doc.opCount).toBe(2);
    await act(async () => { await doc.undo(); });
    expect(registry.getNode(secondPath)).toBeNull(); expect(doc.opCount).toBe(1);
    // MCP records the same resolved menu arguments as one command line and one history step.
    const recorder = new MacroRecorder(), book = macroBookOf(doc);
    recorder.start(doc, book, 'New program', { id: 'hover-project', name: 'Project' });
    const outcome = await runCommandStep({ command: 'ik.path.create', args: args('Program2'), viewer,
      registry: commandRegistry, recorder, doc });
    recorder.stop();
    expect(outcome.result.ok).toBe(true); expect(outcome.recorded).toBe(true); expect(doc.opCount).toBe(2);
    expect(book.macros.get('New program')!.steps).toHaveLength(1);
    expect(book.macros.get('New program')!.steps[0]).toMatchObject({
      kind: 'command', command: 'ik.path.create',
      args: { ...args('Program2'), parentPath: registry.getAddressForNode(viewer.currentModelRoot!) },
    });
    expect(robotActivePaths(registry).resolve(robot).path?.node).toBe(registry.getNode(secondPath));
  }, 180_000);
  it('MCP New path activates the new program without changing the running path, and Stop stops the running one', async () => {
    const f = await fixture('planner'), { viewer, registry, robot, path } = f;
    viewer.setSimulationPaused(USER_PAUSE_REASON, false);
    path.LoopPath = true; path.startPath(); expect(path.PathIsActive).toBe(true);
    // LOP #766: a looping path restarts itself on every completed lap (runSeq++, startPath). The real
    // viewer loop kept ticking through the asynchronous create below, so laps raced the runSeq/startPath
    // assertions (runSeq 6 instead of 1). Hold the clock while the path stays ACTIVE (not paused), so
    // the assertions see only what the create did; the clock runs again before Stop.
    let held = true; viewer.loop.stop(); disposers.push(() => { if (held) viewer.loop.start(); });
    const seq = path.runSeq, targets = [...path.targets];
    const cancel = vi.spyOn(path, 'cancel'), start = vi.spyOn(path, 'startPath');
    const fields = JSON.stringify(path.node.userData.realvirtual.IKPath);
    f.hover(); render(f.view());
    const result = JSON.parse(await new McpCommandTools(() => viewer).webExecute('ik.path.create',
      JSON.stringify({ robotPath: registry.getAddressForNode(robot.node)!, name: 'NewProgram' })));
    expect(result).toMatchObject({ ok: true, value: { name: 'NewProgram', active: true, boundToRobot: true } });
    const created = robot.getPaths().find(p => p.node.name === 'NewProgram')!;
    expect(robotActivePaths(registry).resolve(robot).path).toBe(created);
    expect(created.PathIsActive).toBe(false); expect(created.targets).toHaveLength(0);
    expect(path.PathIsActive).toBe(true); expect(path.runSeq).toBe(seq);
    expect(cancel).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled();
    expect(path.targets).toEqual(targets); expect(JSON.stringify(path.node.userData.realvirtual.IKPath)).toBe(fields);
    expect(f.store.document.opCount).toBe(1);
    held = false; viewer.loop.start();
    const stop = await screen.findByRole('button', { name: `Stop ${path.node.name}` });
    fireEvent.click(stop); await waitFor(() => expect(path.PathIsActive).toBe(false));
    expect(cancel).toHaveBeenCalled();
    expect(created.PathIsActive).toBe(false); expect(f.store.document.opCount).toBe(1);
  }, 180_000);
  it.each(['hmi', 'planner', 'nested'] as const)('%s shares one point context scan across appliesTo, labels and args until the revision changes', async kind => {
    const f = await fixture(kind); f.hover(f.point.node);
    const menus = hoverMenuFor(f.viewer), ctx = { ...hovered!, viewer: f.viewer } as HoverMenuContext;
    const all = vi.spyOn(f.registry, 'getAll'); menus.changed();
    const revision = menus.getSnapshot();
    for (let i = 0; i < 6; i++) {
      const next = { ...ctx };
      for (const entry of menus.applicable(next)) entry.command.args({ ...next });
    }
    expect(menus.getSnapshot()).toBe(revision);
    expect(all.mock.calls.filter(([type]) => type === 'IKPath')).toHaveLength(1);
    menus.changed(); menus.applicable(ctx);
    expect(all.mock.calls.filter(([type]) => type === 'IKPath')).toHaveLength(2);
    const robotCtx = { ...ctx, node: kind === 'hmi' ? f.robot.node : ctx.node, contentNode: f.robot.node, nodeType: 'RobotIK' };
    const robotRevision = menus.getSnapshot();
    for (let i = 0; i < 6; i++) {
      const entries = menus.applicable({ ...robotCtx });
      expect(entries.map(e => e.label)).toEqual([`Run ${f.path.node.name}`, 'Home', 'Jog', 'Rotate', 'New path', `Teach point — ${f.path.node.name}`, 'Reachability: unknown', 'Export program']);
      for (const entry of entries) entry.command.args({ ...robotCtx });
    }
    expect(menus.getSnapshot()).toBe(robotRevision);
    expect(all.mock.calls.filter(([type]) => type === 'IKPath')).toHaveLength(3);
  }, 180_000);
  it('checks an unknown path once, keeps progress visible and shares concurrent UI/MCP reads', async () => {
    const f = await fixture(); f.hover(); render(f.view());
    const query = vi.spyOn(McpRobotTools.prototype, 'queryCheckPath').mockReturnValue({ targets: [{ index: 0, reachable: true }] });
    const execute = vi.spyOn(commandRegistry, 'execute'), before = f.store.document.opCount;
    fireEvent.click(screen.getByRole('button', { name: 'Reachability: unknown' }));
    const checking = screen.getByRole('button', { name: 'Reachability: Checking...' });
    expect(checking.getAttribute('data-state')).toBe('active'); expect(checking.hasAttribute('disabled')).toBe(true);
    fireEvent.click(checking);
    const joined = commandRegistry.execute('ik.path.check', { pathPath: f.registry.getPathForNode(f.path.node)! }, { viewer: f.viewer, origin: 'mcp' });
    expect(execute).toHaveBeenCalledWith('ik.path.check', { pathPath: f.registry.getPathForNode(f.path.node) }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
    expect((await joined).ok).toBe(true);
    const ok = await screen.findByRole('button', { name: 'Reachability: ok' });
    expect(ok.getAttribute('data-state')).toBe('ok'); expect(query).toHaveBeenCalledOnce();
    expect(f.store.document.opCount).toBe(before);
  }, 180_000);
  it.each([
    ['ok', { targets: [{ index: 0, reachable: true }] }, 'Reachability: ok'],
    ['ok', { targets: [{ index: 0, reachable: true }], collision: { checked: true, hits: [] } }, 'Reachability: ok'],
    ['unknown', { targets: [{ index: 0, reachable: true }], collision: { checked: false, reason: 'No collision manager available', hits: [] } }, 'Reachability: ok (collision not checked)'],
    ['unknown', { targets: [{ index: 0, reachable: true }], collision: { checked: false, hits: [] } }, 'Reachability: ok (collision not checked)'],
    ['unknown', { targets: [{ index: 0, reachable: true }], collision: { checked: 'partial', reason: 'Some collision pairs were skipped', hits: [] } }, 'Reachability: ok (collision partly checked)'],
    ['warn', { targets: [{ index: 0, reachable: true, nearLimit: [{ axis: 1 }] }] }, 'Reachability: warn (joint-reserve)'],
    ['warn', { targets: [{ index: 0, reachable: true, nearLimit: [{ axis: 1 }] }], collision: { checked: false, hits: [] } }, 'Reachability: warn (joint-reserve)'],
    ['warn', { targets: [{ index: 0, reachable: true, nearLimit: [{ axis: 1 }] }], collision: { checked: 'partial', hits: [] } }, 'Reachability: warn (joint-reserve)'],
    ['warn', { targets: [{ index: 0, reachable: true, singularity: { near: 'wrist' } }], collision: { checked: false, hits: [] } }, 'Reachability: warn (singularity)'],
    ['error', { targets: [{ index: 0, reachable: true }], collision: { checked: true, hits: [{ segment: 0 }] } }, 'Reachability: error (collision)'],
    ['error', { targets: [{ index: 0, reachable: true }], collision: { checked: 'partial', hits: [{ segment: 0 }] } }, 'Reachability: error (collision)'],
    ['error', { targets: [{ index: 0, reachable: false }] }, 'Reachability: error (unreachable)'],
    ['error', { targets: [{ index: 0, reachable: false }], collision: { checked: false, hits: [] } }, 'Reachability: error (unreachable)'],
    ['unknown', { targets: [{ index: 0, reachable: null }] }, 'Reachability: unknown'],
  ] as const)('publishes cached %s in label and state without pointer motion or a query', async (state, result, label) => {
    const f = await fixture(); f.hover(); render(f.view());
    const query = vi.spyOn(McpRobotTools.prototype, 'queryCheckPath');
    act(() => robotReachCacheFor(f.viewer).write(f.path, result));
    expect((await screen.findByRole('button', { name: label })).getAttribute('data-state')).toBe(state);
    expect(query).not.toHaveBeenCalled();
    act(() => f.viewer.emit('component-field-changed', { nodePath: f.registry.getPathForNode(f.point.node)!, componentType: 'IKTarget', fieldName: 'AxisPos' }));
    expect((await screen.findByRole('button', { name: 'Reachability: unknown' })).getAttribute('data-state')).toBe('unknown');
    expect(query).not.toHaveBeenCalled();
  }, 180_000);
  it.each([
    [false, 'collision not checked'],
    ['partial', 'collision partly checked'],
  ] as const)('rechecks an ok path whose collision coverage is %s instead of navigating to a problem', async (checked, coverage) => {
    const f = await fixture();
    robotReachCacheFor(f.viewer).write(f.path, { targets: [{ index: 0, reachable: true }],
      collision: { checked, reason: 'Collision coverage is incomplete', hits: [] } });
    f.hover(); render(f.view());
    const query = vi.spyOn(McpRobotTools.prototype, 'queryCheckPath').mockReturnValue({ targets: [{ index: 0, reachable: true }],
      collision: { checked: true, hits: [] } });
    const execute = vi.spyOn(commandRegistry, 'execute'), before = f.store.document.opCount;
    const button = screen.getByRole('button', { name: `Reachability: ok (${coverage})` });
    expect(button.getAttribute('data-state')).toBe('unknown');
    fireEvent.click(button);
    expect(execute).toHaveBeenCalledWith('ik.path.check', { pathPath: f.registry.getPathForNode(f.path.node) }, expect.objectContaining({ origin: 'ui' }));
    expect(execute.mock.calls.some(([id]) => id === 'ik.path.selectFirstProblem')).toBe(false);
    expect((await screen.findByRole('button', { name: 'Reachability: ok' })).getAttribute('data-state')).toBe('ok');
    expect(query).toHaveBeenCalledOnce(); expect(f.store.document.opCount).toBe(before);
  }, 180_000);
  it.each(['error', 'warn'] as const)('clicking %s selects the cached problem through the read command without checking again', async state => {
    const f = await fixture();
    robotReachCacheFor(f.viewer).write(f.path, state === 'error' ? { targets: [{ index: 0, reachable: false }] }
      : { targets: [{ index: 0, reachable: true, singularity: { near: 'wrist' } }] });
    f.hover(); render(f.view());
    const query = vi.spyOn(McpRobotTools.prototype, 'queryCheckPath'), execute = vi.spyOn(commandRegistry, 'execute');
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`Reachability: ${state}`) }));
    expect(execute).toHaveBeenCalledWith('ik.path.selectFirstProblem', { pathPath: f.registry.getPathForNode(f.path.node) }, expect.objectContaining({ origin: 'ui' }));
    await waitFor(() => expect(f.viewer.selectionManager.getSnapshot().primaryNode).toBe(f.point.node));
    expect(query).not.toHaveBeenCalled(); expect(f.store.document.opCount).toBe(0);
  }, 180_000);
  it('hides reachability without an active path', async () => {
    const f = await fixture(); f.path.dispose(); f.registry.unregisterSubtree(f.path.node); f.path.node.removeFromParent();
    robotActivePaths(f.registry).clear(); hoverMenuFor(f.viewer).changed(); f.hover(); render(f.view());
    expect(screen.queryByRole('button', { name: /Reachability/ })).toBeNull();
  }, 180_000);
  it('keeps cached reachability separate for nested occurrences of the same robot asset', async () => {
    const f = await fixture('nested'), other = f.robots[1].getPaths()[0];
    const cache = robotReachCacheFor(f.viewer);
    cache.write(f.path, { targets: [{ index: 0, reachable: false }] }); cache.write(other, { targets: [{ index: 0, reachable: true }] });
    f.hover(); const ui = render(f.view());
    expect(screen.getByRole('button', { name: 'Reachability: error (unreachable)' })).not.toBeNull();
    f.hover(f.robots[1].node); ui.rerender(f.view());
    expect(screen.getByRole('button', { name: 'Reachability: ok' })).not.toBeNull();
  }, 180_000);
  it('discards a check that is pending when the model is cleared', async () => {
    const f = await fixture(), cache = robotReachCacheFor(f.viewer); let finish!: (result: RobotReachResult) => void;
    const pending = cache.check(f.path, () => new Promise<RobotReachResult>(resolve => { finish = resolve; }));
    f.hover(); render(f.view()); expect(screen.getByRole('button', { name: 'Reachability: Checking...' })).not.toBeNull();
    act(() => f.viewer.emit('model-cleared', undefined));
    await act(async () => { finish({ targets: [{ index: 0, reachable: true }] }); await pending; });
    expect(cache.size).toBe(0); expect(cache.isChecking(f.path)).toBe(false);
    expect(screen.queryByRole('toolbar', { name: /^Object actions/ })).toBeNull();
  }, 180_000);
  it('aborts the real read command before its numerical query when the model changes', async () => {
    const f = await fixture(), query = vi.spyOn(McpRobotTools.prototype, 'queryCheckPath');
    let pending!: ReturnType<typeof commandRegistry.execute>;
    act(() => {
      pending = commandRegistry.execute('ik.path.check', { pathPath: f.registry.getPathForNode(f.path.node)! }, { viewer: f.viewer, origin: 'mcp' });
      expect(robotReachCacheFor(f.viewer).isChecking(f.path)).toBe(true);
      f.viewer.emit('model-cleared', undefined);
    });
    expect((await pending).ok).toBe(false); expect(query).not.toHaveBeenCalled(); expect(robotReachCacheFor(f.viewer).size).toBe(0);
  }, 180_000);
  it('does not recalculate or select an obsolete problem after invalidation', async () => {
    const f = await fixture(), cache = robotReachCacheFor(f.viewer), query = vi.spyOn(McpRobotTools.prototype, 'queryCheckPath');
    cache.write(f.path, { targets: [{ index: 0, reachable: false }] }); cache.invalidate();
    const result = await commandRegistry.execute('ik.path.selectFirstProblem', { pathPath: f.registry.getPathForNode(f.path.node)! }, { viewer: f.viewer, origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { selected: false } }); expect(query).not.toHaveBeenCalled();
    expect(f.viewer.selectionManager.getSnapshot().primaryNode).not.toBe(f.point.node);
  }, 180_000);
  it('stops observing menu state after null hover and ignores unrelated or repeated path touches', async () => {
    const f = await fixture(); f.hover(); const menus = hoverMenuFor(f.viewer);
    f.viewer.emit('object-hover', null); const revision = menus.getSnapshot();
    pointEditorDocument.refusal = () => 'Changed after hover ended';
    f.viewer.getPlugin('robot-motion-runtime')!.onBeforeFrame!(0, 0);
    expect(menus.getSnapshot()).toBe(revision);
    f.viewer.selectionManager.select(f.registry.getPathForNode(f.robot.node)!);
    f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.node)!);
    f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.node)!);
    expect(menus.getSnapshot()).toBe(revision);
    f.viewer.getPlugin('robot-motion-runtime')!.onBeforeFrame!(0, 0);
    expect(menus.getSnapshot()).toBe(revision);
  }, 180_000);
  it('refreshes selected robot state only in bottom placement and stops after deselection', async () => {
    const placement = localStorage.getItem('rv-hover-menu-placement');
    localStorage.setItem('rv-hover-menu-placement', 'bottom');
    disposers.push(() => {
      if (placement === null) localStorage.removeItem('rv-hover-menu-placement');
      else localStorage.setItem('rv-hover-menu-placement', placement);
    });
    const f = await fixture(), menus = hoverMenuFor(f.viewer);
    const runtime = f.viewer.getPlugin('robot-motion-runtime')!;
    const before = menus.getSnapshot();
    f.viewer.selectionManager.select(f.registry.getPathForNode(f.robot.node)!);
    expect(menus.getSnapshot()).toBe(before);
    runtime.onBeforeFrame!(0, 0);
    f.viewer.emit('object-hover', null);
    const revision = menus.getSnapshot();
    pointEditorDocument.refusal = () => 'Changed while selection is pinned';
    runtime.onBeforeFrame!(0, 0);
    expect(menus.getSnapshot()).toBe(revision + 1);
    f.viewer.selectionManager.select(f.registry.getPathForNode(f.point.node)!);
    runtime.onBeforeFrame!(0, 0);
    expect(menus.getSnapshot()).toBe(revision + 1);
    f.viewer.selectionManager.clear();
    pointEditorDocument.refusal = () => 'Changed after selection ended';
    runtime.onBeforeFrame!(0, 0);
    expect(menus.getSnapshot()).toBe(revision + 1);
  }, 180_000);
  it('invalidates the cached point context after the real remove command and undo/redo without manual menu changes', async () => {
    const f = await fixture(); f.hover(f.point.node);
    const menus = hoverMenuFor(f.viewer), ctx = { ...hovered!, viewer: f.viewer } as HoverMenuContext;
    const remove = menus.applicable(ctx).find(e => e.id.endsWith(':remove'))!;
    const args = remove.command.args(ctx), revision = menus.getSnapshot();
    expect(await commandRegistry.execute('ik.target.remove', args, { viewer: f.viewer, origin: 'ui' }))
      .toMatchObject({ ok: true, value: { nodeDeleted: false } });
    expect(f.path.targets).toHaveLength(0); expect(f.registry.getPathForNode(f.point.node)).not.toBeNull();
    expect(menus.getSnapshot()).toBeGreaterThan(revision);
    expect(menus.applicable(ctx)).toHaveLength(0);
    await f.store.document.undo();
    expect(menus.applicable(ctx).map(e => e.id)).toContain(remove.id);
    await f.store.document.redo(); expect(menus.applicable(ctx)).toHaveLength(0);
  }, 180_000);
  it('invalidates cached active-path labels and args after the real path-create command without pointer motion', async () => {
    const f = await fixture(); robotActivePaths(f.registry).clear(); f.path.StartPath = false; f.hover();
    const menus = hoverMenuFor(f.viewer), ctx = { ...hovered!, viewer: f.viewer } as HoverMenuContext;
    const run = () => menus.applicable(ctx).find(e => e.id.endsWith(':run'))!;
    expect(run().label).toBe(`Run ${f.path.node.name}`);
    expect(run().command.args(ctx)).toMatchObject({ pathPath: f.registry.getPathForNode(f.path.node) });
    const revision = menus.getSnapshot();
    expect(await commandRegistry.execute('ik.path.create', { robotPath: f.registry.getPathForNode(f.robot.node)!, name: 'NewProgram' },
      { viewer: f.viewer, origin: 'ui' })).toMatchObject({ ok: true, value: { ok: true, boundToRobot: true } });
    expect(f.robot.getPaths()).toHaveLength(2); expect(menus.getSnapshot()).toBeGreaterThan(revision);
    expect(run().label).toBe('Run NewProgram');
    expect(run().command.args(ctx)).toMatchObject({ pathPath: f.registry.getPathForNode(f.robot.getPaths().find(p => p.node.name === 'NewProgram')!.node) });
    await f.store.document.undo(); expect(run().label).toBe(`Run ${f.path.node.name}`);
    await f.store.document.redo(); expect(run().label).toBe('Run path');
    f.viewer.emit('object-hover', null); const ended = menus.getSnapshot();
    await f.store.document.undo(); expect(menus.getSnapshot()).toBe(ended);
  }, 180_000);
  it('removes the unique containing path even when a different path is active, and uses active membership only for shared points', async () => {
    const f = await fixture(), parentPath = f.registry.getPathForNode(f.viewer.currentModelRoot!)!;
    expect(f.viewer.createComponentNode({ parentPath, name: 'OtherProgram', position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
      components: { IKPath: { RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: f.registry.getAddressForNode(f.robot.node)! }, Path: [] } } }, 'other-program')).toBe(true);
    const other = f.registry.getByPath<RVIKPath>('IKPath', `${parentPath}/OtherProgram`)!;
    robotActivePaths(f.registry).used(other); f.hover(f.point.node);
    const ctx = { ...hovered!, viewer: f.viewer } as HoverMenuContext, menus = hoverMenuFor(f.viewer);
    const args = () => menus.applicable(ctx).find(e => e.id.endsWith(':remove'))!.command.args(ctx);
    expect(args()).toMatchObject({ pathPath: f.registry.getPathForNode(f.path.node), index: 0, keepNode: true });
    other.node.userData.realvirtual.IKPath.Path = [{ type: 'ComponentReference', componentType: 'IKTarget', address: f.registry.getAddressForNode(f.point.node)! }];
    other.rebuildTargets(f.registry); menus.changed();
    expect(args()).toMatchObject({ pathPath: f.registry.getPathForNode(other.node), index: 0, keepNode: true });
    expect(await commandRegistry.execute('ik.target.remove', args(), { viewer: f.viewer, origin: 'ui' })).toMatchObject({ ok: true, value: { nodeDeleted: false } });
    expect(other.targets).toHaveLength(0); expect(f.path.targets[0]).toBe(f.point); expect(f.registry.getPathForNode(f.point.node)).not.toBeNull();
  }, 180_000);
  it('hides document edits in a non-saveable document and keeps runtime commands', async () => {
    const f = await fixture(); pointEditorDocument.refusal = () => 'The document is not saveable';
    f.hover(); const ui = render(f.view());
    expect(screen.queryByRole('button', { name: /Teach point/ })).toBeNull(); expect(screen.getByRole('button', { name: 'Home' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'New path' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Export program' }).hasAttribute('disabled')).toBe(false);
    f.hover(f.point.node); ui.rerender(f.view());
    expect(screen.queryByRole('button', { name: 'Remove from path' })).toBeNull(); expect(screen.getByRole('button', { name: 'Move robot here' })).not.toBeNull();
    const robotPath = f.registry.getPathForNode(f.robot.node)!;
    expect(await commandRegistry.execute('ik.robot.teach', { robotPath }, { viewer: f.viewer, origin: 'mcp' })).toMatchObject({ ok: false, reason: 'The document is not saveable' });
  }, 180_000);
  it('allows teaching in the idle asset editor and keeps motion/run refusals without a preview provider', async () => {
    const f = await fixture(); setActiveEditTarget({ available: true, persistsTo: 'asset', setField() {}, unsetField() {}, async withTransaction(_label, fn) { await fn(); } } satisfies EditTarget);
    f.hover(); render(f.view()); expect(screen.queryByRole('button', { name: 'Home' })).toBeNull();
    const args = { robotPath: f.registry.getPathForNode(f.robot.node)!, home: true };
    const enabled = commandRegistry.enabled('ik.robot.goTo', args, f.viewer);
    expect(enabled).not.toBe(true);
    expect(await commandRegistry.execute('ik.robot.goTo', args, { viewer: f.viewer, origin: 'mcp' })).toMatchObject({ ok: false, reason: enabled !== true ? enabled.reason : '' });
    expect(enabled !== true && enabled.reason).toBe('Start the test run to move the robot');
    // Phase 3: Teach writes the asset document outside the test run.
    const pathArgs = { robotPath: args.robotPath, pathPath: f.registry.getPathForNode(f.path.node)! };
    expect(commandRegistry.enabled('ik.robot.teach', pathArgs, f.viewer)).toBe(true);
    expect(screen.getByRole('button', { name: `Teach point — ${f.path.node.name}` }).hasAttribute('disabled')).toBe(false);
    expect(screen.queryByRole('button', { name: `Run ${f.path.node.name}` })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Jog' })).toBeNull();
    expect(await commandRegistry.execute('ik.path.run', pathArgs, { viewer: f.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, reason: 'Start the test run to run the path' });
    expect(await commandRegistry.execute('ik.robot.jog', { robotPath: args.robotPath, on: true }, { viewer: f.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, reason: 'Start the test run to move the robot' });
    expect(screen.getByRole('button', { name: 'Export program' }).hasAttribute('disabled')).toBe(false);
  }, 180_000);
  it('updates an open menu from Run to Stop, including state and active path label, without pointer motion', async () => {
    const f = await fixture(); f.hover(); render(f.view());
    act(() => { f.path.startPath(); });
    const stop = await screen.findByRole('button', { name: `Stop ${f.path.node.name}` });
    expect(stop.getAttribute('data-state')).toBe('active'); expect(stop.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: `Run ${f.path.node.name}` })).toBeNull();
    act(() => { f.path.cancel(); });
    expect(await screen.findByRole('button', { name: `Run ${f.path.node.name}` })).not.toBeNull();
  }, 180_000);
  it.each(['before hover', 'while the menu is open'] as const)('names the running path when another path is selected %s', async timing => {
    const f = await fixture(), parentPath = f.registry.getPathForNode(f.viewer.currentModelRoot!)!;
    expect(f.viewer.createComponentNode({ parentPath, name: 'RunningProgram',
      position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: { IKPath: {
        RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: f.registry.getAddressForNode(f.robot.node)! },
        Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address: f.registry.getAddressForNode(f.point.node)! }] } } })).toBe(true);
    const runningPath = f.registry.getByPath<RVIKPath>('IKPath', `${parentPath}/RunningProgram`)!;
    f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.node)!);
    runningPath.startPath(); expect(runningPath.PathIsActive).toBe(true); expect(f.path.PathIsActive).toBe(false);
    if (timing === 'before hover') {
      f.viewer.selectionManager.select(f.registry.getPathForNode(runningPath.node)!);
      f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.node)!);
    }
    f.hover(); render(f.view());
    expect(await screen.findByRole('button', { name: 'Stop RunningProgram' })).not.toBeNull();
    if (timing === 'while the menu is open') {
      act(() => {
        f.viewer.selectionManager.select(f.registry.getPathForNode(runningPath.node)!);
        f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.node)!);
      });
    }
    expect(await screen.findByRole('toolbar', { name: `Object actions: ${f.robot.node.name} · ${f.path.node.name}` })).not.toBeNull();
    expect(screen.queryByRole('button', { name: `Stop ${f.path.node.name}` })).toBeNull();
    const stop = screen.getByRole('button', { name: 'Stop RunningProgram' }), execute = vi.spyOn(commandRegistry, 'execute');
    fireEvent.click(stop);
    expect(execute).toHaveBeenCalledWith('ik.robot.stop', { robotPath: f.registry.getPathForNode(f.robot.node) }, expect.objectContaining({ origin: 'ui' }));
    await waitFor(() => expect(runningPath.PathIsActive).toBe(false));
  }, 180_000);
  it.each(['goTo', 'Jog'] as const)('labels %s without a running path as Stop robot even with a selected path', async kind => {
    const f = await fixture(); f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.node)!);
    f.hover(); render(f.view());
    act(() => {
      expect(beginRobotManualMotion(f.robot, { kind, present: () => true })).toBeUndefined();
      f.viewer.getPlugin('robot-motion-runtime')!.onBeforeFrame!(0, 0);
    });
    expect(robotManualMotionOf(f.robot)?.kind).toBe(kind); expect(f.path.PathIsActive).toBe(false);
    expect(await screen.findByRole('button', { name: 'Stop robot' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: `Stop ${f.path.node.name}` })).toBeNull();
  }, 180_000);
  it('names the active chain member and uses Stop robot while no member is active', async () => {
    const f = await fixture(); f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.node)!);
    f.path.LoopPath = true;
    expect(startRobotPath(f.path)).toBeUndefined();
    expect(robotPathChainActive(f.robot)).toBe(true); expect(f.path.PathIsActive).toBe(false);
    f.hover(); render(f.view());
    expect(await screen.findByRole('button', { name: 'Stop robot' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: `Stop ${f.path.node.name}` })).toBeNull();
    act(() => { f.path.startPath(); });
    expect(f.path.PathIsActive).toBe(true);
    expect(await screen.findByRole('button', { name: `Stop ${f.path.node.name}` })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop robot' })).toBeNull();
  }, 180_000);
  it('does not guess among paths and refreshes the label when a path is chosen', async () => {
    const f = await fixture();
    const parentPath = f.registry.getPathForNode(f.viewer.currentModelRoot!)!;
    expect(f.viewer.createComponentNode({ parentPath, name: 'OtherProgram',
      position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: { IKPath: {
        RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: f.registry.getAddressForNode(f.robot.node)! }, Path: [] } } })).toBe(true);
    const node = f.registry.getNode(`${parentPath}/OtherProgram`)!;
    const second = f.registry.componentOn<RVIKPath>(node, 'IKPath')!;
    robotActivePaths(f.registry).clear(); f.path.StartPath = false; second.StartPath = false;
    f.hover(); render(f.view()); expect(screen.queryByRole('button', { name: 'Teach point' })).toBeNull();
    expect(screen.getByRole('button', { name: 'New path' }).hasAttribute('disabled')).toBe(false);
    const en = commandRegistry.enabled('ik.robot.teach', { robotPath: f.registry.getPathForNode(f.robot.node)! }, f.viewer);
    expect(en).toEqual({ reason: 'Select a path of this robot first' });
    expect(screen.queryByRole('button', { name: 'Export program' })).toBeNull();
    act(() => { f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.node)!); });
    expect(await screen.findByRole('button', { name: `Run ${f.path.node.name}` })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Export program' }).hasAttribute('disabled')).toBe(false);
  }, 180_000);
  it('removes an open menu synchronously while the existing transform gizmo is being dragged', async () => {
    const f = await fixture(); f.hover(); render(f.view()); expect(screen.getByRole('toolbar', { name: /^Object actions/ })).not.toBeNull();
    const gizmo = new TransformGizmo(f.viewer); disposers.push(() => gizmo.dispose()); gizmo.attach([f.point.node]); gizmo.update();
    const probe = gizmo as unknown as { beginDrag(e: PointerEvent, handle: 'center'): void; endDrag(): void };
    act(() => probe.beginDrag(new PointerEvent('pointerdown', { clientX: 180, clientY: 260, pointerId: 9 }), 'center'));
    expect(gizmo.isDragging).toBe(true);
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: /^Object actions/ })).toBeNull());
    act(() => probe.endDrag()); expect(gizmo.isDragging).toBe(false);
  }, 180_000);
  it('refreshes an open command after foreign ownership changes and matches its MCP refusal', async () => {
    const f = await fixture(); f.hover(); render(f.view());
    act(() => { claimAxes(f.robot.getAxisDrives(), { name: 'External controller' }); });
    expect(screen.getByRole('button', { name: 'Home' })).not.toBeNull();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Home' })).toBeNull());
    const args = { robotPath: f.registry.getPathForNode(f.robot.node)!, home: true };
    const en = commandRegistry.enabled('ik.robot.goTo', args, f.viewer);
    expect(await commandRegistry.execute('ik.robot.goTo', args, { viewer: f.viewer, origin: 'mcp' })).toMatchObject({ ok: false, reason: en !== true ? en.reason : '' });
    expect(robotManualMotionOf(f.robot)).toBeNull();
  }, 180_000);
});

// plan-2524: a robot a Robot MotionGroup drives. The port stands in for the PLC feature (Private); its real
// resolution is covered by Private tests/plc-motion-hover-plc-driven.test.ts.
describe('robot hover menu at a PLC-driven robot', () => {
  const saved = robotTools.group;
  afterEach(() => { robotTools.group = saved; });
  async function plcFixture(config: (robot: RVRobotIK, f: Awaited<ReturnType<typeof fixture>>) => PlcDrivenRobot | null) {
    const f = await fixture();
    robotTools.group = { ownerOf: () => null, configuredFor: (robot, registry) => registry === f.registry ? config(robot, f) : null };
    const robotPath = f.registry.getPathForNode(f.robot.node)!, menus = hoverMenuFor(f.viewer);
    menus.changed();
    const offered = () => menus.applicable({ ...hovered!, viewer: f.viewer } as HoverMenuContext).map(e => [e.label, e.command.id]);
    return { ...f, robotPath, menus, offered };
  }
  const bound = (programAddress: string | null): PlcDrivenRobot =>
    ({ groupName: 'RobotGroup', programAddress, programName: programAddress ? 'P20_Robot' : null });
  const programOf = (f: Awaited<ReturnType<typeof fixture>>) => f.registry.getAddressForNode(f.viewer.currentModelRoot!)!;

  it('offers only what acts, names group and program in the title and opens the ST program', async () => {
    const f = await plcFixture((robot, w) => robot === w.robot ? bound(programOf(w)) : null);
    const program = programOf(f);
    f.hover(); render(f.view());
    expect(f.offered()).toEqual([['Home', 'ik.robot.goTo'], ['Jog', 'ik.robot.jog'], ['Rotate', 'ik.robot.toggleRotation'],
      [`Teach point — ${f.path.node.name}`, 'ik.robot.teach'], ['Open ST program', 'ui.panel.toggle']]);
    expect(screen.getByRole('toolbar', { name: `Object actions: ${f.robot.node.name} · Driven by PLC (RobotGroup / P20_Robot)` })).not.toBeNull();
    for (const name of [/Teach point/, /^Run /, /Reachability/, 'Export program']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByRole('button', { name: 'Home' })).not.toBeNull();
    // One rule for the menu and the MCP door: the hidden Teach and web_execute refuse with the same text.
    const reason = plcDrivenTeachRefusal(bound(program));
    expect(reason).toBe(`Driven by PLC (MotionGroup 'RobotGroup', program 'P20_Robot'): points come with plan-2404`);
    const teachArgs = { robotPath: f.robotPath, pathPath: f.registry.getPathForNode(f.path.node)! };
    expect(commandRegistry.enabled('ik.robot.teach', teachArgs, f.viewer)).toEqual({ reason });
    expect(commandRegistry.enabled('ik.robot.teach', { robotPath: f.robotPath }, f.viewer)).toEqual({ reason });
    const count = f.path.targets.length, paths = f.registry.getAll('IKPath').length;
    expect(await commandRegistry.execute('ik.robot.teach', { robotPath: f.robotPath }, { viewer: f.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, reason });
    expect(f.path.targets).toHaveLength(count); expect(f.registry.getAll('IKPath')).toHaveLength(paths);
    expect(f.store.document.opCount).toBe(0);
    const execute = vi.spyOn(commandRegistry, 'execute');
    const open = screen.getByRole('button', { name: 'Open ST program' });
    expect(open.getAttribute('data-rv-command-id')).toBe('ui.panel.toggle');
    fireEvent.click(open);
    expect(execute).toHaveBeenCalledWith('ui.panel.toggle', { panelId: 'plc-editor', target: program },
      expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
  }, 180_000);
  it('names an unbound program in the title and offers no Open ST program', async () => {
    const f = await plcFixture((robot, w) => robot === w.robot ? bound(null) : null);
    f.hover(); render(f.view());
    expect(screen.getByRole('toolbar', { name: `Object actions: ${f.robot.node.name} · Driven by PLC (RobotGroup / program unbound)` })).not.toBeNull();
    // Rotation handles are a session UI toggle, independent of the PLC program binding.
    expect(f.offered().map(([, id]) => id)).toEqual(['ik.robot.goTo', 'ik.robot.jog', 'ik.robot.toggleRotation', 'ik.robot.teach']);
    expect(screen.getByRole('button', { name: 'Rotate' }).getAttribute('aria-pressed')).toBe('false');
    expect(commandRegistry.enabled('ik.robot.teach', { robotPath: f.robotPath }, f.viewer))
      .toEqual({ reason: `Driven by PLC (MotionGroup 'RobotGroup', program 'unbound'): points come with plan-2404` });
  }, 180_000);
  it('offers no Open ST program in the Viewer mode, where the PLC editor window is hidden', async () => {
    const f = await plcFixture((robot, w) => robot === w.robot ? bound(programOf(w)) : null);
    activateContext('mode:viewer'); f.hover(); render(f.view());
    expect(screen.queryByRole('button', { name: 'Open ST program' })).toBeNull();
    expect(f.offered().map(([label]) => label)).not.toContain('Open ST program');
    expect(screen.getByRole('toolbar', { name: /Driven by PLC \(RobotGroup \/ P20_Robot\)/ })).not.toBeNull();
  }, 180_000);
  it('updates an open menu when the configuration changes, without pointer motion', async () => {
    let driven = true;
    const f = await plcFixture((robot, w) => driven && robot === w.robot ? bound(programOf(w)) : null);
    f.hover(); render(f.view());
    expect(screen.getByRole('button', { name: 'Open ST program' })).not.toBeNull();
    act(() => { driven = false; f.menus.changed(); });
    expect(await screen.findByRole('button', { name: 'Export program' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Open ST program' })).toBeNull();
    expect(screen.getByRole('toolbar', { name: `Object actions: ${f.robot.node.name} · ${f.path.node.name}` })).not.toBeNull();
    act(() => { driven = true; f.menus.changed(); });
    expect(await screen.findByRole('button', { name: 'Open ST program' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Export program' })).toBeNull();
  }, 180_000);
  it.each([['no configuredFor (Community)', false], ['configuredFor without a group', true]] as const)(
    'keeps the menu unchanged with %s', async (_name, withLookup) => {
      const f = await fixture();
      robotTools.group = withLookup ? { ownerOf: () => null, configuredFor: () => null } : { ownerOf: () => null };
      hoverMenuFor(f.viewer).changed(); f.hover();
      const ctx = { ...hovered!, viewer: f.viewer } as HoverMenuContext;
      expect(hoverMenuFor(f.viewer).applicable(ctx).map(e => [e.label, e.command.id])).toEqual([[`Run ${f.path.node.name}`, 'ik.path.run'],
        ['Home', 'ik.robot.goTo'], ['Jog', 'ik.robot.jog'], ['Rotate', 'ik.robot.toggleRotation'], ['New path', 'ik.path.create'], [`Teach point — ${f.path.node.name}`, 'ik.robot.teach'],
        ['Reachability: unknown', 'ik.path.check'], ['Export program', 'ui.panel.toggle']]);
      expect(hoverMenuFor(f.viewer).titleFor(ctx)).toBe(`${f.robot.node.name} · ${f.path.node.name}`);
      expect(commandRegistry.enabled('ik.robot.teach', { robotPath: f.registry.getPathForNode(f.robot.node)! }, f.viewer)).toBe(true);
    }, 180_000);
});


describe('point toolbar release gate', () => {
  async function pointFixture(Host = ContextToolbar) {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointToolbar', 'robot.pointGizmo']);
    const f = await fixture();
    // The hover-only rig has no OPW parameters and its alternating Y/Z axes cannot
    // derive an OPW adapter. Supply the editor's rig prerequisite; the solver below
    // supplies the configurations, so this fixture does not test physical IK accuracy.
    Object.assign(f.robot.node.userData.realvirtual.RobotIK, { a1: .1, a2: -.1, b: 0, c1: .5, c2: .7, c3: .7, c4: .1 });
    f.robot.invalidateKinematics();
    f.viewer.setSimulationPaused(USER_PAUSE_REASON, false);
    const doc = f.store.document, snapshot = f.store.getSnapshot();
    vi.spyOn(f.store, 'getSnapshot').mockReturnValue({ ...snapshot, draft: snapshot.draft ?? {} as NonNullable<typeof snapshot.draft> });
    vi.spyOn(f.store, 'isTransient').mockReturnValue(false);
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as ProjectBackend);
    await commandRegistry.preload(['ik.target.teach', 'ik.target.insert', 'ik.target.reorder', 'ik.target.setInterpolation', 'ik.target.solve']);
    const branches = [[-30, 0, 0, 0, 0, 0], [...f.point.AxisPos], [40, 0, 0, 0, 0, 0], [70, 0, 0, 0, 0, 0]];
    const solve = vi.fn(() => branches.map(angles => ({ angles, reachable: true })));
    ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveCobot: solve });
    disposers.push(() => { ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); });
    if (!f.viewer.getPlugin('ik-target-edit')) f.viewer.use(new IKTargetEditPlugin());
    await f.viewer.whenSceneReady();
    f.hover(f.point.node);
    const targetPath = f.registry.getPathForNode(f.point.node)!;
    f.viewer.selectionManager.select(targetPath);
    expect(ikEditStore.isActiveFor(f.viewer, targetPath)).toBe(true);
    // Both panel commands must be ready before assertions inspect the complete toolbar.
    await commandRegistry.preload(['ik.target.toggleParameters', 'ik.target.toggleSolutions'], f.viewer);
    expect(commandRegistry.enabled('ik.target.toggleParameters', { targetPath }, f.viewer)).toBe(true);
    expect(commandRegistry.enabled('ik.target.toggleSolutions', { targetPath }, f.viewer)).toBe(true);
    const view = () => <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><Host viewer={f.viewer} /></RVViewerProvider></ThemeProvider>;
    const rendered = render(view());
    await screen.findByRole('button', { name: 'Edit parameters' });
    const ctx = () => ({ ...hovered!, viewer: f.viewer } as HoverMenuContext);
    const entries = () => hoverMenuFor(f.viewer).applicable(ctx());
    const buttons = () => screen.queryAllByRole('button').filter(button => button.getAttribute('data-rv-command-id')?.startsWith('ik.'));
    const labels = () => buttons().map(button => button.getAttribute('aria-label'));
    const execute = async (id: string) => {
      const entry = entries().find(e => e.id === `robot-quick-program:${id}`)!;
      expect(entry).toBeDefined();
      let off = () => {};
      const done = new Promise<import('../src/core/hmi/rv-command-registry').ExecuteResult>(resolve => {
        off = commandRegistry.onExecuted(event => { if (event.id === entry.command.id) { off(); resolve(event.result); } });
      });
      try {
        let result!: import('../src/core/hmi/rv-command-registry').ExecuteResult;
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: entry.label })); result = await done; });
        return result;
      } finally { off(); }
    };
    return { ...f, doc, ctx, entries, buttons, labels, execute, branches, solve, rerender: () => rendered.rerender(view()) };
  }

  it('selecting a point keeps parameters closed; the command button toggles its portalled glass panel without history', async () => {
    const f = await pointFixture();
    const button = screen.getByRole('button', { name: 'Edit parameters' });
    const before = f.doc.opCount, stored = JSON.stringify(f.point.node.userData.realvirtual);
    expect(ikEditStore.getSnapshot()?.path).toBe(f.registry.getPathForNode(f.point.node));
    expect(popoverStore.getSnapshot()).toBeNull();
    expect(screen.queryByRole('region', { name: 'Edit parameters' })).toBeNull();
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.querySelector('[data-testid="TuneIcon"]')).not.toBeNull();
    fireEvent.mouseOver(button);
    await screen.findByRole('tooltip', { name: 'Edit parameters' });
    const execute = vi.spyOn(commandRegistry, 'execute');
    expect((await f.execute('point-parameters')).ok).toBe(true);
    const panel = await screen.findByRole('region', { name: 'Edit parameters' });
    const toolbar = screen.getByRole('toolbar');
    expect(toolbar.contains(panel)).toBe(false);
    expect(document.getElementById(button.getAttribute('aria-controls')!)).toBe(panel);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.getAttribute('data-state')).toBe('active');
    await waitFor(() => expect(screen.queryByRole('tooltip', { name: 'Edit parameters' })).toBeNull());
    expect(execute).toHaveBeenCalledWith('ik.target.toggleParameters', { targetPath: f.registry.getPathForNode(f.point.node) }, expect.objectContaining({ origin: 'ui' }));
    const expected = document.createElement('div'); expected.style.backgroundColor = TOOL_PANEL_SURFACE_SX.backgroundColor.replace(' !important', '');
    expect(TOOL_PANEL_SURFACE_SX.backgroundColor).toBe(`${PANEL_SURFACE} !important`);
    expect(getComputedStyle(panel).backgroundColor).toBe(expected.style.backgroundColor);
    expected.style.backgroundColor = TOOL_BUTTON_SURFACE_SX.backgroundColor.replace(' !important', '');
    expect(getComputedStyle(toolbar).backgroundColor).toBe(expected.style.backgroundColor);
    expect(getComputedStyle(panel).backgroundColor).not.toBe(getComputedStyle(toolbar).backgroundColor);
    for (const property of ['backgroundImage', 'opacity', 'backdropFilter', 'borderTopColor', 'borderRadius', 'boxShadow'] as const)
      expect(getComputedStyle(panel)[property]).toBe(getComputedStyle(toolbar)[property]);
    for (const name of ['+ before', '+ after', 'Teach', 'Delete', 'Previous IK configuration', 'Next IK configuration'])
      expect(within(panel).queryByRole('button', { name })).toBeNull();
    for (const label of ['Pos (mm) X', 'Rot (\u00b0) X', 'Speed', 'Wait (s)']) expect(within(panel).getByLabelText(label)).toBeTruthy();
    expect(within(panel).getByText('Pick&Place').getBoundingClientRect().width).toBeGreaterThan(0);
    expect(within(panel).getByRole('checkbox', { name: 'Pick&Place' })).toBeTruthy();
    expected.style.backgroundColor = FIELD_BG;
    expect(getComputedStyle(within(panel).getByRole('combobox', { name: 'Interpolation' }).closest('.MuiInputBase-root')!).backgroundColor).toBe(expected.style.backgroundColor);
    // The bottom toolbar has no space below: Popper must flip above the actual button.
    await waitFor(() => expect(panel.closest('[data-popper-placement]')?.getAttribute('data-popper-placement')).toBe('top-start'));
    expect((await f.execute('point-parameters')).ok).toBe(true);
    expect(screen.queryByRole('region', { name: 'Edit parameters' })).toBeNull();
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(f.doc.opCount).toBe(before); expect(JSON.stringify(f.point.node.userData.realvirtual)).toBe(stored);
  }, 180_000);

  it('Escape closes one panel, retains the selected point and restores focus; reselect and deselect reset it', async () => {
    const f = await pointFixture(), targetPath = f.registry.getPathForNode(f.point.node)!;
    await f.execute('point-parameters');
    const panel = await screen.findByRole('region', { name: 'Edit parameters' });
    const close = within(panel).getByRole('button', { name: 'Close' });
    act(() => close.focus()); fireEvent.keyDown(close, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Edit parameters' })).toBeNull());
    expect(f.viewer.selectionManager.getSnapshot().selectedPaths).toEqual([targetPath]);
    expect(ikEditStore.getSnapshot()?.path).toBe(targetPath);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit parameters' }));
    await f.execute('point-parameters');
    act(() => f.viewer.selectionManager.clear());
    expect(screen.queryByRole('region', { name: 'Edit parameters' })).toBeNull();
    expect(popoverStore.getSnapshot()).toBeNull();
    act(() => f.viewer.selectionManager.select(targetPath));
    expect(screen.getByRole('button', { name: 'Edit parameters' }).getAttribute('aria-pressed')).toBe('false');
    await f.execute('point-parameters');
    expect((await f.execute('insert-after')).ok).toBe(true);
    const next = f.path.targets.find(point => point !== f.point)!;
    act(() => f.viewer.selectionManager.select(f.registry.getPathForNode(next.node)!));
    expect(screen.queryByRole('region', { name: 'Edit parameters' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit parameters' }).getAttribute('aria-pressed')).toBe('false');
    act(() => f.viewer.selectionManager.select(targetPath));
    expect(popoverStore.getSnapshot()).toBeNull();
  }, 180_000);

  it('keeps the panel open across field commits and refuses another viewer or a stale target', async () => {
    const f = await pointFixture(), targetPath = f.registry.getPathForNode(f.point.node)!;
    await f.execute('point-parameters');
    const panel = await screen.findByRole('region', { name: 'Edit parameters' });
    const speed = within(panel).getByLabelText('Speed');
    fireEvent.change(speed, { target: { value: '0.5' } }); fireEvent.keyDown(speed, { key: 'Enter' });
    await waitFor(() => expect(f.point.SpeedToTarget).toBe(0.5));
    expect(screen.getByRole('region', { name: 'Edit parameters' })).toBe(panel);
    expect(commandRegistry.enabled('ik.target.toggleParameters', { targetPath: 'stale' }, f.viewer)).not.toBe(true);
    expect(commandRegistry.enabled('ik.target.toggleParameters', { targetPath }, { registry: f.registry } as typeof f.viewer)).not.toBe(true);
  }, 180_000);

  it('uses the same parameter command and anchored panel in the alternative hover toolbar', async () => {
    const f = await pointFixture(HoverMenuLayer);
    const button = screen.getByRole('button', { name: 'Edit parameters' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    fireEvent.mouseOver(button);
    await screen.findByRole('tooltip', { name: 'Edit parameters' });
    expect((await f.execute('point-parameters')).ok).toBe(true);
    const panel = await screen.findByRole('region', { name: 'Edit parameters' });
    expect(document.getElementById(button.getAttribute('aria-controls')!)).toBe(panel);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(screen.queryByRole('tooltip', { name: 'Edit parameters' })).toBeNull());
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('false'));
    expect(ikEditStore.getSnapshot()?.path).toBe(f.registry.getPathForNode(f.point.node));
    expect(screen.queryByRole('region', { name: 'Edit parameters' })).toBeNull();
  }, 180_000);

  it('shows stopped point actions, absolute configuration indices, and hides both ends of a one-point path', async () => {
    const f = await pointFixture();
    expect(f.labels()).toEqual(['Move robot here', 'Edit parameters', 'Teach', '+ before', '+ after', 'PTP', '\u25c0 2/4', 'Solutions', '2/4 \u25b6', 'Rotate', 'Delete']);
    expect(screen.queryByRole('button', { name: 'Up' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Down' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Move robot here' }).hasAttribute('data-primary')).toBe(true);
    expect(f.entries().filter(e => e.command.id === 'ik.target.solve').map(e => e.command.args(f.ctx())))
      .toEqual([{ targetPath: f.registry.getPathForNode(f.point.node), pathPath: f.registry.getPathForNode(f.path.node), solutionIndex: 0 },
        { targetPath: f.registry.getPathForNode(f.point.node), pathPath: f.registry.getPathForNode(f.path.node), solutionIndex: 2 }]);
    expect((await f.execute('config-next')).ok).toBe(true);
    expect(f.labels()).toContain('3/4 \u25b6');
    await act(async () => { await f.doc.undo(); }); expect(f.labels()).toContain('2/4 \u25b6');
    act(() => { f.point.AxisPos = f.branches[0]; hoverMenuFor(f.viewer).changed(); });
    expect(screen.getByRole('button', { name: '\u25c0 1/4' })).not.toBeNull();
    expect(f.entries().find(e => e.id.endsWith(':config-previous'))!.command.args(f.ctx())).toMatchObject({ solutionIndex: 3 });
  }, 180_000);

  it('groups the point commands, uses distinct icons, text motion switch and one shared stepper', async () => {
    const f = await pointFixture();
    const ids = ['point-teach', 'insert-before', 'insert-after', 'up', 'down', 'interpolation', 'config-previous', 'config-solutions', 'config-next', 'point-rotate'];
    const entries = f.entries().filter(e => ids.includes(e.id.split(':')[1]));
    expect(entries.map(e => e.id.split(':')[1])).toEqual(ids);
    expect(entries.map(e => e.group)).toEqual(['teach', 'insert', 'insert', 'reorder', 'reorder', 'interpolation', 'configuration', 'configuration', 'configuration', 'transform']);
    expect(entries.map(e => e.tooltip)).toEqual([
      'Teach: take the current robot pose into this point', 'Insert a new point before this one', 'Insert a new point after this one',
      'Move this point up in the path', 'Move this point down in the path', 'Motion type: PTP or LIN',
      'Previous solution', 'Choose a solution; hover to preview', 'Next solution', 'Rotate: show rotation handles',
    ]);
    expect(screen.getByRole('button', { name: 'Teach' }).querySelector('[data-testid="MyLocationIcon"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: '+ before' }).querySelector('[data-testid="PinBeforeIcon"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: '+ after' }).querySelector('[data-testid="PinAfterIcon"]')).not.toBeNull();
    const motion = screen.getByRole('button', { name: 'PTP' });
    expect(motion.textContent).toBe('PTP| LIN'); expect(motion.querySelector('svg')).toBeNull();
    expect(motion.getAttribute('aria-pressed')).toBe('false');
    const stepper = screen.getByRole('group', { name: 'Previous point / next point' });
    expect(stepper.querySelectorAll('button')).toHaveLength(3); expect(stepper.textContent).toBe('2/4');
    const middle = within(stepper).getByRole('button', { name: 'Solutions' });
    expect(Array.from(stepper.querySelectorAll('button'))[1]).toBe(middle);
    expect(middle.textContent).toBe('2/4'); expect(middle.querySelector('svg')).toBeNull();
    expect(middle.getAttribute('data-rv-command-id')).toBe('ik.target.toggleSolutions');
    expect(screen.getAllByText('2/4')).toHaveLength(1);
    fireEvent.mouseOver(screen.getByRole('button', { name: 'Teach' }));
    expect((await screen.findByRole('tooltip')).textContent).toBe(entries[0].tooltip);
    fireEvent.mouseOut(screen.getByRole('button', { name: 'Teach' }));
    expect((await f.execute('insert-after')).ok).toBe(true);
    expect(screen.getByRole('button', { name: 'Down' }).querySelector('[data-testid="KeyboardDoubleArrowDownIcon"]')).not.toBeNull();
    act(() => { f.viewer.selectionManager.select(f.registry.getPathForNode(f.path.targets[1].node)!); f.hover(f.path.targets[1].node); });
    expect(screen.getByRole('button', { name: 'Up' }).querySelector('[data-testid="KeyboardDoubleArrowUpIcon"]')).not.toBeNull();
  }, 180_000);

  it('Rotate button and generic command share session state and leave saved document content unchanged', async () => {
    const f = await pointFixture();
    const gizmo = createRobotPointGizmo(f.viewer, { mayEdit: () => true, live: () => true,
      commit: vi.fn(async () => true), cancelled() {} })!;
    disposers.push(() => gizmo.dispose());
    gizmo.show({ node: f.point.node, robot: f.robot } as IKEditCandidate);
    const savedPoint = () => {
      const clone = cloneOwnContent(f.point.node); sanitizeUserDataForExport(clone);
      const data: unknown[] = [];
      clone.traverse(node => data.push({ name: node.name, extras: node.userData, position: node.position.toArray(), quaternion: node.quaternion.toArray(), scale: node.scale.toArray() }));
      return JSON.stringify(data);
    };
    const before = savedPoint(), ops = f.doc.opCount, history = f.doc.captureHistory();
    const storage = JSON.stringify({ ...localStorage });
    const rings = () => f.viewer.scene.getObjectByName('__rvTransformGizmo')!.children.filter(n => n.userData.gizmoRotation);
    expect(gizmo.gizmo.rotationEnabled).toBe(false); expect(rings().every(n => !n.visible)).toBe(true);
    expect(screen.getByRole('button', { name: 'Rotate' }).getAttribute('aria-pressed')).toBe('false');
    expect((await f.execute('point-rotate')).ok).toBe(true);
    expect(robotGizmoRotation()).toBe(true); expect(gizmo.gizmo.rotationEnabled).toBe(true);
    expect(rings().every(n => n.visible)).toBe(true);
    expect(screen.getByRole('button', { name: 'Rotate' }).getAttribute('aria-pressed')).toBe('true');
    // A read-only edit target does not block this view toggle; moving still has its existing gate.
    act(() => setActiveEditTarget({ available: false, persistsTo: 'none', setField() {}, unsetField() {}, async withTransaction() {} }));
    await act(async () => {
      expect((await commandRegistry.execute('ik.robot.toggleRotation', {}, { viewer: f.viewer, origin: 'mcp' })).ok).toBe(true);
    });
    expect(robotGizmoRotation()).toBe(false); expect(gizmo.gizmo.rotationEnabled).toBe(false);
    expect(rings().every(n => !n.visible)).toBe(true);
    expect(f.doc.opCount).toBe(ops); expect(f.doc.captureHistory()).toEqual(history);
    expect(savedPoint()).toBe(before); expect(JSON.stringify({ ...localStorage })).toBe(storage);
  }, 180_000);

  it('updates interpolation labels after change, undo, redo and selection; Unsynced displays PTP', async () => {
    const f = await pointFixture();
    const label = () => f.buttons().find(button => button.getAttribute('data-rv-command-id') === 'ik.target.setInterpolation')!.getAttribute('aria-label');
    expect(label()).toBe('PTP');
    expect((await f.execute('interpolation')).ok).toBe(true); expect(label()).toBe('LIN');
    await act(async () => { await f.doc.undo(); }); expect(label()).toBe('PTP');
    await act(async () => { await f.doc.redo(); }); expect(label()).toBe('LIN');
    await act(async () => {
      expect((await commandRegistry.execute('ik.target.setInterpolation', {
        targetPath: f.registry.getPathForNode(f.point.node), mode: 'PointToPointUnsynced',
      }, { viewer: f.viewer, origin: 'ui' })).ok).toBe(true);
    });
    expect(label()).toBe('PTP');
    expect((await f.execute('insert-after')).ok).toBe(true);
    const second = f.path.targets[1];
    act(() => {
      second.InterpolationToTarget = 'Linear'; second.AxisPos = f.branches[3];
      f.viewer.selectionManager.select(f.registry.getPathForNode(second.node)!); f.hover(second.node);
    });
    expect(label()).toBe('LIN'); expect(f.labels()).toContain('4/4 \u25b6');
    expect(f.labels()).toContain('Up'); expect(f.labels()).not.toContain('Down');
    act(() => { f.viewer.selectionManager.select(f.registry.getPathForNode(f.point.node)!); f.hover(f.point.node); });
    expect(label()).toBe('PTP'); expect(f.labels()).toContain('2/4 \u25b6');
    expect(f.labels()).toContain('Down'); expect(f.labels()).not.toContain('Up');
  }, 180_000);

  it.each(['path', 'jog', 'live', 'foreign', 'group', 'chain'] as const)('hides Move and Teach but keeps ghost Config for %s ownership through the real toolbar', async kind => {
    const f = await pointFixture();
    const previousGroup = robotTools.group; disposers.push(() => { robotTools.group = previousGroup; });
    // Real order: the other owner holds the axes first, then the user selects the point. Selecting first would let
    // the point editor claim the axes, and the axis ownership correctly refuses the later foreign claim.
    const targetPath = f.registry.getPathForNode(f.point.node)!;
    act(() => f.viewer.selectionManager.clear());
    act(() => {
      if (kind === 'path') f.path.startPath();
      else if (kind === 'jog') expect(beginRobotManualMotion(f.robot, { kind: 'Jog', present: () => true })).toBeUndefined();
      else if (kind === 'live') f.robot.getAxisDrives()[0].liveControlled = true;
      else if (kind === 'foreign') claimAxes(f.robot.getAxisDrives(), { name: 'External controller' });
      else if (kind === 'group') robotTools.group = { ownerOf: () => ({ runtimeKey: 'Group' }) };
      else { f.path.LoopPath = true; expect(startRobotPath(f.path)).toBeUndefined(); f.path.PathIsActive = false; }
    });
    act(() => { f.viewer.selectionManager.select(targetPath); hoverMenuFor(f.viewer).changed(); });
    expect(f.buttons().map(button => button.getAttribute('data-rv-command-id'))).not.toContain('ik.robot.goTo');
    expect(screen.queryByRole('button', { name: 'Teach' })).toBeNull();
    expect(f.buttons().filter(button => button.getAttribute('data-rv-command-id') === 'ik.target.solve')).toHaveLength(2);
    // J1c permits an async authoring command while motion remains owned. Freeze
    // simulation ticks so these spies measure authoring, not the owner's normal drive updates.
    f.viewer.setSimulationPaused('busy-solve-invariant', true);
    const axes = f.robot.getAxisDrives().map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)]);
    const claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
    const writes = f.robot.getAxisDrives().map(d => vi.spyOn(d, 'applyToNode'));
    expect((await f.execute('config-next')).ok).toBe(true);
    expect(f.point.AxisPos).toEqual(f.branches[2]);
    expect(f.robot.getAxisDrives().map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)])).toEqual(axes);
    // Licence slot reserved by the solve command; axes stay untouched (asserted above).
    writes.forEach(write => expect(write).not.toHaveBeenCalled()); expect(claim).toHaveBeenCalled();
    const entry = f.entries().find(e => e.command.id === 'ik.target.teach')!;
    expect(commandRegistry.enabled(entry.command.id, entry.command.args(f.ctx()), f.viewer)).not.toBe(true);
  }, 180_000);

  it('hides configurations below two solutions and every point action except Delete for multiple selections', async () => {
    const f = await pointFixture();
    vi.spyOn(robotTools.current!, 'pointConfigurations').mockReturnValue({ solutions: [f.branches[0]], selectedIndex: 0, closestIndex: 0, rejected: 0, rejectedAxes: [] });
    act(() => { hoverMenuFor(f.viewer).changed(); });
    expect(f.buttons().some(button => button.getAttribute('data-rv-command-id') === 'ik.target.solve')).toBe(false);
    expect((await f.execute('insert-after')).ok).toBe(true);
    act(() => { f.viewer.selectionManager.selectPaths(f.path.targets.map(p => f.registry.getPathForNode(p.node)!)); });
    expect(await screen.findByRole('button', { name: 'Delete' })).not.toBeNull();
    expect(f.labels()).toEqual(['Delete']);
  }, 180_000);

  it('bounds solves and configuration reads over repeated hover renders and rechecks changed state', async () => {
    const f = await pointFixture();
    const configurations = vi.spyOn(robotTools.current!, 'pointConfigurations');
    const initial = f.solve.mock.calls.length;
    for (let i = 0; i < 20; i++) act(() => { f.hover(f.point.node); f.rerender(); });
    expect(f.solve.mock.calls.length).toBe(initial); expect(configurations).not.toHaveBeenCalled();
    act(() => { f.point.AxisPos = [...f.branches[2]]; hoverMenuFor(f.viewer).changed(); });
    expect(f.labels()).toContain('3/4 \u25b6');
    expect(configurations).toHaveBeenCalledTimes(1);
    const changed = f.solve.mock.calls.length;
    expect(changed - initial).toBeLessThanOrEqual(3);
    for (let i = 0; i < 20; i++) act(() => { f.hover(f.point.node); f.rerender(); });
    expect(f.solve.mock.calls.length).toBe(changed); expect(configurations).toHaveBeenCalledTimes(1);
  }, 180_000);

  it('advances two absolute configuration indices through the toolbar without a document', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointToolbar']);
    const f = await fixture();
    setSceneStore(null as unknown as SceneStore);
    f.viewer.setSimulationPaused(USER_PAUSE_REASON, false);
    vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
    await commandRegistry.preload(['ik.target.solve']);
    const first = [...f.point.AxisPos];
    const branches = [first, first.map((v, i) => i === 0 ? v + 20 : v), first.map((v, i) => i === 0 ? v + 40 : v)];
    ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
      solveCobot: () => branches.map(angles => ({ angles, reachable: true })) });
    disposers.push(() => { ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); });
    f.hover(f.point.node);
    f.viewer.selectionManager.select(f.registry.getPathForNode(f.point.node)!);
    render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><ContextToolbar viewer={f.viewer} /></RVViewerProvider></ThemeProvider>);
    const execute = vi.spyOn(commandRegistry, 'execute');
    fireEvent.click(await screen.findByRole('button', { name: '1/3 \u25b6' }));
    await waitFor(() => expect(f.point.AxisPos).toEqual(branches[1]));
    fireEvent.click(await screen.findByRole('button', { name: '2/3 \u25b6' }));
    await waitFor(() => expect(f.point.AxisPos).toEqual(branches[2]));
    expect(await screen.findByRole('button', { name: '3/3 \u25b6' })).not.toBeNull();
    expect(execute.mock.calls.filter(call => call[0] === 'ik.target.solve').map(call => call[1]))
      .toEqual([{ targetPath: f.registry.getPathForNode(f.point.node), pathPath: f.registry.getPathForNode(f.path.node), solutionIndex: 1 },
        { targetPath: f.registry.getPathForNode(f.point.node), pathPath: f.registry.getPathForNode(f.path.node), solutionIndex: 2 }]);
  }, 180_000);

  it('leaves the existing point entries when the gate is off through the real toolbar', async () => {
    const f = await fixture(); f.hover(f.point.node);
    f.viewer.selectionManager.select(f.registry.getPathForNode(f.point.node)!);
    render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><ContextToolbar viewer={f.viewer} /></RVViewerProvider></ThemeProvider>);
    expect(await screen.findByRole('button', { name: 'Move robot here' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Remove from path' })).not.toBeNull();
    for (const name of ['Teach', '+ before', '+ after', 'Delete', 'Up', 'Down', 'PTP', 'LIN']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(hoverMenuFor(f.viewer).applicable({ ...hovered!, viewer: f.viewer } as HoverMenuContext).map(e => e.label))
      .toEqual(['Move robot here', 'Remove from path']);
  }, 180_000);
});
