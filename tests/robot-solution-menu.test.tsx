// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { userEvent } from 'vitest/browser';
import { robotHoverWorld } from './helpers/robot-hover-world';
import { authoringRailFixture } from './helpers/external-axis-authoring-fixture';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { ObjectHoverState } from '../src/hooks/use-hover';
import ContextToolbar from '../src/core/hmi/ContextToolbar';
import HoverMenuLayer from '../src/core/hmi/HoverMenuLayer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { resetDynamicContexts } from '../src/core/hmi/ui-context-store';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { hoverMenuFor } from '../src/core/hmi/hover-menu-registry';
import { toolbarContains } from '../src/core/hmi/ToolbarPopover';
import { popoverContentRegistry, popoverStore } from '../src/core/hmi/popover-store';
import { pointConfigurations } from '../src/core/hmi/robot-point-solution-authority';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { RVRobotGhost } from '../src/core/engine/rv-robot-ghost';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { USER_PAUSE_REASON } from '../src/core/engine/rv-constants';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { stackEntries, topEntry } from '../src/core/hmi/window-stack';
let hovered: ObjectHoverState | null = null;
vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => hovered }));
const releases: Array<() => void> = [];
beforeEach(() => { hovered = null; resetDynamicContexts(); setOverlayVisible('tooltips', true);
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointToolbar', 'robot.pointGizmo']); });
afterEach(() => { cleanup(); releases.splice(0).reverse().forEach(off => off()); popoverStore.hide(); ikEditStore.clear();
  releaseAllAxes(); setActiveEditTarget(null); setSceneStore(null as unknown as SceneStore);
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function fixture(Host: typeof ContextToolbar) {
  const world = await robotHoverWorld('hmi'), { viewer } = world; releases.push(world.h.dispose);
  const store = new SceneStore(viewer); setSceneStore(store); releases.push(() => store.dispose());
  const snapshot = store.getSnapshot();
  vi.spyOn(store, 'getSnapshot').mockReturnValue({ ...snapshot, draft: snapshot.draft ?? {} as NonNullable<typeof snapshot.draft> });
  vi.spyOn(store, 'isTransient').mockReturnValue(false);
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as ProjectBackend);
  for (const descriptor of createIkCommandDescriptors()) releases.push(commandRegistry.register(descriptor));
  await commandRegistry.preload(['ik.target.solve', 'ik.target.toggleSolutions']);
  pointEditorDocument.refusal = () => undefined;
  viewer.setSimulationPaused('nested-fixture', false); viewer.setSimulationPaused(USER_PAUSE_REASON, false);
  const robot = world.robots[0], target = robot.getPaths()[0].targets[0], registry = viewer.registry!;
  Object.assign(robot.node.userData.realvirtual.RobotIK, { a1: .1, a2: -.1, b: 0, c1: .5, c2: .7, c3: .7, c4: .1 });
  robot.invalidateKinematics();
  const branches = [[-30, 0, 0, 0, 0, 0], [...target.AxisPos], [40, 0, 0, 0, 0, 0]];
  target.AxisPos = branches[1].slice();
  Object.assign(robot.getAxisDrives()[0], { UseLimits: true, LowerLimit: -31, UpperLimit: 100 });
  const solve = vi.fn(() => branches.map(angles => ({ angles, reachable: true })));
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveCobot: solve });
  if (!viewer.getPlugin('ik-target-edit')) viewer.use(new IKTargetEditPlugin());
  await viewer.whenSceneReady();
  const targetPath = registry.getPathForNode(target.node)!;
  hovered = { node: target.node, contentNode: target.node, nodeType: 'IKTarget', nodePath: targetPath,
    pointer: { x: 180, y: 260 }, mesh: target.node, hitPoint: null };
  viewer.emit('object-hover', hovered); viewer.selectionManager.select(targetPath);
  expect(ikEditStore.isActiveFor(viewer, targetPath)).toBe(true);
  robot.getAxisDrives().forEach((drive, index) => { drive.currentPosition = branches[0][index]; });
  hoverMenuFor(viewer).changed();
  render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}><Host viewer={viewer} /></RVViewerProvider>
    <button style={{ position: 'fixed', top: 0, right: 0 }}>Outside solutions</button>
  </ThemeProvider>);
  const trigger = await screen.findByRole('button', { name: 'Solutions' });
  const open = async (key?: '{Enter}' | ' ') => {
    const currentTrigger = await screen.findByRole('button', { name: 'Solutions' });
    if (key) {
      act(() => currentTrigger.focus());
      await userEvent.keyboard(key);
    } else await act(async () => { fireEvent.click(currentTrigger); });
    const panel = await screen.findByRole('region', { name: 'Solutions' });
    expect(document.getElementById(currentTrigger.getAttribute('aria-controls')!)).toBe(panel);
    expect(panel.getAttribute('data-rv-toolbar-popover')).toBe('ik-solutions');
    expect(panel.hasAttribute('data-ui-panel')).toBe(true);
    await waitFor(() => expect(topEntry()?.id).toBe('toolbar-popover:ik-solutions'));
    return panel;
  };
  return { viewer, registry, robot, target, targetPath, branches, trigger, open, solve, doc: store.document };
}

describe.each([['bottom', ContextToolbar], ['anchored', HoverMenuLayer]] as const)('solution menu in %s toolbar', (_name, Host) => {
  it('uses the middle stepper command, separates current from closest, warns, holds its portal, and leaves history untouched on hover', async () => {
    const f = await fixture(Host), inspect = vi.spyOn(robotTools.current!, 'pointConfigurations');
    const preview = vi.spyOn(robotTools.current!, 'previewPointSolution');
    const show = vi.spyOn(RVRobotGhost.prototype, 'show');
    const execute = vi.spyOn(commandRegistry, 'execute');
    const before = f.doc.opCount, history = f.doc.captureHistory(), extras = JSON.stringify(f.target.node.userData.realvirtual);
    const drives = f.robot.getAxisDrives().map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite]);
    const panel = await f.open(), rows = within(panel).getAllByRole('menuitemradio');
    expect(rows).toHaveLength(3); expect(rows[1].getAttribute('aria-checked')).toBe('true');
    expect(within(rows[0]).getByText('Closest to live pose')).toBeTruthy(); expect(within(rows[1]).getByText('Current')).toBeTruthy();
    expect(within(rows[0]).getByText('Near limit A1: 1 deg')).toBeTruthy();
    expect(within(panel).queryByText(/Front|Back|Undetermined/)).toBeNull();
    expect(f.trigger.getAttribute('aria-pressed')).toBe('true');
    expect(f.trigger.textContent).toBe('2/3'); expect(document.getElementById(f.trigger.getAttribute('aria-controls')!)).toBe(panel);
    const toolbar = screen.getByRole('toolbar'); expect(toolbar.contains(panel)).toBe(false); expect(toolbarContains(toolbar, rows[0])).toBe(true);
    if (_name === 'bottom') await waitFor(() => expect(panel.closest('[data-popper-placement]')?.getAttribute('data-popper-placement')).toBe('top-start'));
    expect(execute).toHaveBeenCalledWith('ik.target.toggleSolutions', { targetPath: f.targetPath }, expect.objectContaining({ origin: 'ui' }));
    execute.mockClear(); const inspections = inspect.mock.calls.length, solves = f.solve.mock.calls.length;
    fireEvent.mouseEnter(rows[2]);
    expect(preview).toHaveBeenLastCalledWith(f.robot, f.branches[2], undefined);
    expect(show).toHaveBeenLastCalledWith(f.robot, f.branches[2], undefined, 'reachable');
    fireEvent.mouseLeave(within(panel).getByRole('menu'));
    expect(execute).not.toHaveBeenCalled(); expect(inspect).toHaveBeenCalledTimes(inspections); expect(f.solve).toHaveBeenCalledTimes(solves);
    expect(f.doc.opCount).toBe(before); expect(f.doc.captureHistory()).toEqual(history);
    expect(JSON.stringify(f.target.node.userData.realvirtual)).toBe(extras);
    expect(f.robot.getAxisDrives().map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite])).toEqual(drives);
    // Opening samples live values again; revisions refresh while staying mounted.
    f.robot.getAxisDrives().forEach((d, index) => { d.currentPosition = f.branches[2][index]; });
    fireEvent.mouseEnter(rows[2]);
    act(() => hoverMenuFor(f.viewer).changed());
    await waitFor(() => expect(within(rows[2]).getByText('Closest to live pose')).toBeTruthy());
    expect(show.mock.results.at(-1)?.value).toBe(true);
    expect((show.mock.contexts.at(-1) as RVRobotGhost).root.visible).toBe(true);
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    const reopened = await f.open();
    expect(within(within(reopened).getAllByRole('menuitemradio')[2]).getByText('Closest to live pose')).toBeTruthy();
  }, 180_000);
  it('uses keyboard navigation and selects exactly through solve; Escape and outside click close the shared window stack', async () => {
    const f = await fixture(Host), execute = vi.spyOn(commandRegistry, 'execute');
    const panel = await f.open('{Enter}'), rows = within(panel).getAllByRole('menuitemradio');
    act(() => rows[1].focus()); fireEvent.keyDown(rows[1], { key: 'ArrowDown' }); expect(document.activeElement).toBe(rows[2]);
    fireEvent.keyDown(rows[2], { key: 'Home' }); expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(rows[0], { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Solutions' })).toBeNull());
    expect(stackEntries().some(entry => entry.id === 'toolbar-popover:ik-solutions')).toBe(false);
    expect(document.activeElement).toBe(f.trigger); expect(f.viewer.selectionManager.primaryNode).toBe(f.target.node);
    await f.open(' '); await new Promise(resolve => setTimeout(resolve, 0));
    // A canvas click also picks/clears the scene selection and may be covered by the
    // anchored toolbar. Use a real outside control to test ClickAway independently.
    await userEvent.click(screen.getByRole('button', { name: 'Outside solutions' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Solutions' })).toBeNull());
    expect(popoverStore.getSnapshot()).toBeNull();
    expect(stackEntries().some(entry => entry.id === 'toolbar-popover:ik-solutions')).toBe(false);
    expect(f.viewer.selectionManager.primaryNode).toBe(f.target.node);
    const reopened = await f.open('{Enter}'); execute.mockClear();
    act(() => within(reopened).getAllByRole('menuitemradio')[2].focus());
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Solutions' })).toBeNull());
    expect(stackEntries().some(entry => entry.id === 'toolbar-popover:ik-solutions')).toBe(false);
    expect(execute.mock.calls.filter(([id]) => id === 'ik.target.solve')).toEqual([
      ['ik.target.solve', { targetPath: f.targetPath, solutionIndex: 2 }, { viewer: f.viewer, origin: 'ui' }],
    ]);
    expect(f.target.AxisPos).toEqual(f.branches[2]);
  }, 180_000);
  it('closes on deactivation, releases content, and works after reactivation', async () => {
    const f = await fixture(Host), runtime = f.viewer.getPlugin('robot-motion-runtime')!;
    const panel = await f.open(); fireEvent.mouseEnter(within(panel).getAllByRole('menuitemradio')[0]);
    act(() => runtime.onDeactivate!(f.viewer));
    expect(popoverStore.getSnapshot()).toBeNull(); expect(popoverContentRegistry.get('ik-solutions')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Solutions' })).toBeNull();
    act(() => runtime.onActivate!(f.viewer));
    expect(popoverContentRegistry.get('ik-solutions')).not.toBeNull();
    await screen.findByRole('button', { name: 'Solutions' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Solutions' })); });
    expect(await screen.findByRole('region', { name: 'Solutions' })).toBeTruthy();
  }, 180_000);
  it('shows gated physical labels while the menu and warnings remain available without the gate', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointToolbar', 'robot.pointGizmo', 'robot.armConfiguration']);
    const f = await fixture(Host), expected = pointConfigurations(f.robot, f.target);
    expect(expected.details?.every(detail => detail.labels)).toBe(true);
    const panel = await f.open(); expect(within(panel).getAllByText(/Solution [1-3] \u00b7 /)).toHaveLength(3);
  }, 180_000);
});
it('carries the fixed rail value and its real limit proximity into each preview without moving the rail', async () => {
  const f = await authoringRailFixture(true, 'Fixed'); releases.push(f.boot.h.dispose);
  const set = pointConfigurations(f.robot, f.target), before = f.rail.currentPosition;
  expect(set.details).toHaveLength(set.solutions.length); expect(set.details?.[0].railMm).toBe(500);
  expect(set.details?.[0].nearLimit?.at(-1)).toMatchObject({ axisIndex: 6, unit: 'mm' });
  const show = vi.spyOn(RVRobotGhost.prototype, 'show');
  const hide = robotTools.current!.previewPointSolution!(f.robot, set.solutions[0], set.details![0].railMm);
  expect(show).toHaveBeenLastCalledWith(f.robot, set.solutions[0], 500, 'reachable'); hide();
  expect(f.rail.currentPosition).toBe(before);
}, 180_000);
