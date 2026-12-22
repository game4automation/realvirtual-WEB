// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { MyLocation } from '@mui/icons-material';
import { authoringRailFixture, INITIAL } from './helpers/external-axis-authoring-fixture';
import { robotHoverWorld } from './helpers/robot-hover-world';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { ObjectHoverState } from '../src/hooks/use-hover';
import ContextToolbar from '../src/core/hmi/ContextToolbar';
import HoverMenuLayer from '../src/core/hmi/HoverMenuLayer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { hoverMenuFor } from '../src/core/hmi/hover-menu-registry';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { robotJogOf, updateRobotJogs } from '../src/core/engine/rv-robot-jog';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { stepRobotManualMotions, stopAllRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { resetDynamicContexts } from '../src/core/hmi/ui-context-store';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { USER_PAUSE_REASON } from '../src/core/engine/rv-constants';

let hovered: ObjectHoverState | null = null;
vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => hovered }));
const releases: Array<() => void> = [];
beforeEach(() => { hovered = null; resetDynamicContexts(); setOverlayVisible('tooltips', true); });
afterEach(() => {
  cleanup(); stopAllRobotManualMotions(); releases.splice(0).reverse().forEach(fn => fn());
  setActiveEditTarget(null); setSceneStore(null as unknown as SceneStore); releaseAllAxes();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});

async function fixture() {
  const f = await authoringRailFixture(false, 'Fixed'); releases.push(f.boot.h.dispose);
  f.viewer.setSimulationPaused('nested-fixture', false); f.poseRail(0); applyAnglesToDrives(f.robot, INITIAL);
  const store = new SceneStore(f.viewer); setSceneStore(store); releases.push(() => store.dispose());
  for (const d of createIkCommandDescriptors()) releases.push(commandRegistry.register(d));
  await commandRegistry.preload(['ik.robot.jog', 'ik.robot.previewConfiguration', 'ik.robot.switchConfiguration']);
  pointEditorDocument.refusal = () => undefined;
  const robotPath = f.registry.getPathForNode(f.robot.node)!;
  const send = (on: boolean) => commandRegistry.execute('ik.robot.jog', { robotPath, on }, { viewer: f.viewer, origin: 'ui' });
  const menus = hoverMenuFor(f.viewer);
  const click = async (label: string, command: string, args: object) => {
    const execute = vi.spyOn(commandRegistry, 'execute');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label }));
      const result = execute.mock.results.at(-1)!;
      expect((await result.value).ok).toBe(true);
    });
    expect(execute).toHaveBeenLastCalledWith(command, args, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
  };
  return { ...f, robotPath, store, send, menus, click };
}

describe.each([['bottom', ContextToolbar], ['anchored', HoverMenuLayer]] as const)('%s Jog commands', (_placement, Host) => {
  it('pins without hover/selection, cycles session settings through UI commands, and restores the robot set', async () => {
    const f = await fixture(), doc = f.store.document, fields = JSON.stringify(f.robot.node.userData.realvirtual);
    expect(f.viewer.selectionManager.getSnapshot().nodes).toEqual([]); expect(hovered).toBeNull();
    render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><Host viewer={f.viewer} /></RVViewerProvider></ThemeProvider>);
    await act(async () => { expect((await f.send(true)).ok).toBe(true); });
    const session = robotJogOf(f.robot)!;
    expect(f.menus.effectiveContext()?.ctx.node).toBe(f.robot.node);
    expect(f.menus.effectiveContext()?.providers).toEqual(['robot-jog']);
    const pin = f.menus.effectiveContext()!;
    const entries = f.menus.applicable(pin.ctx);
    expect(entries.find(entry => entry.id === 'robot-jog:home')!.command.args(pin.ctx)).toEqual({ robotPath: f.robotPath, home: true });
    const teach = entries.find(entry => entry.id === 'robot-jog:teach')!;
    expect(teach.command.id).toBe('ik.robot.teach');
    // Thomas 05.12.: Teach uses MyLocation (AddLocationAlt only for a new path). This fixture does not render the
    // Teach button (it only checked the registry entry before), so the icon is asserted on the entry itself.
    expect(teach.icon).toBe(MyLocation);
    expect(teach.command.args(pin.ctx)).toEqual({ robotPath: f.robotPath, pathPath: f.registry.getPathForNode(f.path.node) });
    expect(screen.getByRole('button', { name: 'End jog' }).hasAttribute('data-primary')).toBe(true);
    expect(entries.find(entry => entry.id === 'robot-jog:end')!.shortcut).toBe('J');
    expect(screen.queryByRole('button', { name: /^Run / })).toBeNull();
    expect(screen.getByRole('button', { name: 'Jog frame' }).textContent).toBe('World');
    await f.click('Jog frame', 'ik.robot.jog', { robotPath: f.robotPath, on: true, frame: 'tool' });
    expect(session.frame).toBe('tool'); expect(screen.getByRole('button', { name: 'Jog frame' }).textContent).toBe('Tool');
    for (const stepMm of [1, 10, 100, 0]) {
      await f.click('Linear step', 'ik.robot.jog', { robotPath: f.robotPath, on: true, stepMm });
      expect(session.settings.stepMm).toBe(stepMm);
      expect(screen.getByRole('button', { name: 'Linear step' }).textContent).toBe(stepMm ? `${stepMm} mm` : 'cont.');
    }
    for (const stepDeg of [1, 5, 15, 0]) {
      await f.click('Angular step', 'ik.robot.jog', { robotPath: f.robotPath, on: true, stepDeg });
      expect(session.settings.stepDeg).toBe(stepDeg);
      expect(screen.getByRole('button', { name: 'Angular step' }).textContent).toBe(stepDeg ? `${stepDeg}°` : 'cont.');
    }
    for (const speedPercent of [100, 50, 25, 10, null]) {
      await f.click('Jog speed', 'ik.robot.jog', { robotPath: f.robotPath, on: true, speedPercent });
      expect(session.settings.speedPercent).toBe(speedPercent);
      expect(screen.getByRole('button', { name: 'Jog speed' }).textContent).toBe(speedPercent === null ? 'max' : `${speedPercent} %`);
    }
    expect(doc.opCount).toBe(0); expect(doc.canUndo()).toBe(false);
    expect(JSON.stringify(f.robot.node.userData.realvirtual)).toBe(fields);
    act(() => {
      const pin = f.menus.effectiveContext()!; hovered = pin.ctx;
      if (Host === ContextToolbar) f.viewer.selectionManager.select(f.robotPath);
    });
    await f.click('End jog', 'ik.robot.jog', { robotPath: f.robotPath, on: false });
    expect(robotJogOf(f.robot)).toBeNull(); expect(f.menus.effectiveContext()).toBeNull();
    expect(await screen.findByRole('button', { name: 'Jog' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'End jog' })).toBeNull();
  }, 180_000);
  it('re-pins the same live jog after a variant edit-target change', async () => {
    const f = await fixture();
    render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><Host viewer={f.viewer} /></RVViewerProvider></ThemeProvider>);
    await act(async () => { expect((await f.send(true)).ok).toBe(true); });
    const session = robotJogOf(f.robot)!;
    act(() => setActiveEditTarget({ available: true, persistsTo: 'variant' } as EditTarget));
    expect(f.menus.effectiveContext()).toBeNull();
    act(() => { updateRobotJogs(); f.menus.changed(); });
    expect(robotJogOf(f.robot)).toBe(session);
    expect(f.menus.effectiveContext()?.ctx.node).toBe(f.robot.node);
    expect(f.menus.effectiveContext()?.providers).toEqual(['robot-jog']);
    expect(screen.getByRole('button', { name: 'End jog' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Jog frame' }).textContent).toBe('World');
    act(() => setActiveEditTarget(null));
    act(() => { updateRobotJogs(); f.menus.changed(); });
    expect(robotJogOf(f.robot)).toBe(session);
    expect(screen.getByRole('button', { name: 'End jog' })).toBeTruthy();
    act(() => setActiveAssetContext(null));
    expect(f.menus.effectiveContext()).toBeNull();
    act(() => { updateRobotJogs(); f.menus.changed(); });
    expect(robotJogOf(f.robot)).toBe(session);
    expect(f.menus.effectiveContext()?.ctx.node).toBe(f.robot.node);
    expect(screen.getByRole('button', { name: 'End jog' })).toBeTruthy();
  }, 180_000);
});

it.each([['bottom', ContextToolbar], ['anchored', HoverMenuLayer]] as const)('cycles configuration previews in both directions and switches the preview with its expected token (%s)', async (_placement, Host) => {
  const f = await fixture(), branches = [INITIAL, INITIAL.map((value, i) => i === 0 ? value + 20 : value), INITIAL.map((value, i) => i === 0 ? value + 40 : value)];
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => branches.map(angles => ({ angles, reachable: true })) });
  f.robot.getAxisDrives().forEach(d => { d.TargetSpeed = 100; });
  render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><Host viewer={f.viewer} /></RVViewerProvider></ThemeProvider>);
  await act(async () => { expect((await f.send(true)).ok).toBe(true); });
  const session = robotJogOf(f.robot)!, expected = session.configurations().expected, pose = f.robot.getAxisDrives().map(d => d.currentPosition);
  expect(session.previewedIndex).toBeNull(); expect(screen.queryByRole('button', { name: 'Switch configuration' })).toBeNull();
  for (const [label, solutionIndex] of [['Previous configuration', 2], ['Next configuration', 0], ['Next configuration', 1]] as const) {
    await f.click(label, 'ik.robot.previewConfiguration', { robotPath: f.robotPath, solutionIndex, expected });
    expect(session.previewedIndex).toBe(solutionIndex);
    expect(screen.getByRole('button', { name: 'Previous configuration' }).textContent).toBe(`${solutionIndex + 1}/3`);
    expect(screen.getByRole('button', { name: 'Next configuration' }).textContent).toBe('');
    expect(screen.getAllByText(`${solutionIndex + 1}/3`)).toHaveLength(1);
    expect(f.viewer.scene.getObjectByName('__rvRobotGhost')?.visible).toBe(true);
    expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(pose);
    if (solutionIndex === 0) expect(screen.queryByRole('button', { name: 'Switch configuration' })).toBeNull();
  }
  await f.click('Switch configuration', 'ik.robot.switchConfiguration', { robotPath: f.robotPath, solutionIndex: 1, expected });
  expect(session.previewedIndex).toBeNull(); expect(screen.queryByRole('button', { name: 'Switch configuration' })).toBeNull();
  act(() => stepRobotManualMotions(10));
  expect(session.profileActive).toBe(false); expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(branches[1]);
  expect(f.store.document.opCount).toBe(0);
  await f.click('Next configuration', 'ik.robot.previewConfiguration', { robotPath: f.robotPath, solutionIndex: 2, expected });
  const otherGhost = robotTools.current!.solutionGhost(f.viewer.scene);
  expect(otherGhost.show(f.robot, branches[0], undefined, 'reachable')).toBe(true);
  expect(session.previewedIndex).toBeNull();
  act(() => updateRobotJogs());
  expect(screen.queryByRole('button', { name: 'Switch configuration' })).toBeNull();
  otherGhost.dispose();
  await f.click('Next configuration', 'ik.robot.previewConfiguration', { robotPath: f.robotPath, solutionIndex: 2, expected });
  act(() => session.requestPose()); expect(session.previewedIndex).toBeNull();
  await act(async () => { await f.send(false); }); expect(session.previewedIndex).toBeNull();
}, 180_000);

// plan-2592: the bar hides what cannot run, and Jog runs only in Play. Pause and Play alone (no other
// re-render: no hover, selection, registry or document change) must hide and show it again.
it('Play/Pause toggles the jog entry in the bottom toolbar', async () => {
  const f = await fixture();
  f.viewer.setSimulationPaused(USER_PAUSE_REASON, false);
  expect(f.viewer.isSimulationPaused, f.viewer.simulationPauseReasons.join(', ')).toBe(false);
  act(() => f.viewer.selectionManager.select(f.robotPath));
  render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}><ContextToolbar viewer={f.viewer} /></RVViewerProvider></ThemeProvider>);
  expect(await screen.findByRole('button', { name: 'Jog' })).toBeTruthy();
  const revision = f.menus.getSnapshot();
  act(() => f.viewer.setSimulationPaused(USER_PAUSE_REASON, true));
  expect(f.viewer.isSimulationPaused).toBe(true);
  expect(screen.queryByRole('button', { name: 'Jog' })).toBeNull();
  act(() => f.viewer.setSimulationPaused(USER_PAUSE_REASON, false));
  expect(f.viewer.isSimulationPaused).toBe(false);
  expect(screen.getByRole('button', { name: 'Jog' })).toBeTruthy();
  expect(f.menus.getSnapshot()).toBe(revision); // the pause alone re-rendered the bar
}, 180_000);

it('keeps the latest of two Jog sessions and restores the older pin when it ends', async () => {
  const f = await robotHoverWorld('planner'); releases.push(f.h.dispose);
  f.viewer.setSimulationPaused('nested-fixture', false);
  f.viewer.setSimulationPaused(USER_PAUSE_REASON, false);
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => [{ angles: [0, 0, 0, 0, 0, 0], reachable: true }] });
  const menus = hoverMenuFor(f.viewer);
  for (const robot of f.robots) {
    const result = await commandRegistry.execute('ik.robot.jog', { robotPath: f.viewer.registry!.getPathForNode(robot.node), on: true }, { viewer: f.viewer, origin: 'ui' });
    expect(result).toMatchObject({ ok: true });
    expect(menus.effectiveContext()?.ctx.node).toBe(robot.node);
  }
  const revision = menus.getSnapshot(); menus.changed(); expect(menus.getSnapshot()).toBe(revision + 1);
  const latest = f.robots[1];
  await commandRegistry.execute('ik.robot.jog', { robotPath: f.viewer.registry!.getPathForNode(latest.node), on: false }, { viewer: f.viewer, origin: 'ui' });
  expect(menus.effectiveContext()?.ctx.node).toBe(f.robots[0].node);
  stopAllRobotManualMotions(); expect(menus.effectiveContext()).toBeNull();
}, 180_000);

it.each(['remove', 'document', 'model', 'dispose'] as const)('releases the pin on %s and does not resurrect a stale session', async kind => {
  const f = await fixture(); expect((await f.send(true)).ok).toBe(true); expect(f.menus.effectiveContext()).not.toBeNull();
  if (kind === 'remove') { f.registry.unregisterComponent('RobotIK', f.robotPath); f.viewer.emit('editor-structure-changed', undefined); }
  else if (kind === 'document') setActiveEditTarget({ available: true, persistsTo: 'asset' } as EditTarget);
  else if (kind === 'model') f.viewer.clearModel();
  else f.viewer.getPlugin('robot-motion-runtime')!.dispose!();
  f.menus.changed(); expect(f.menus.effectiveContext()).toBeNull();
  if (kind === 'dispose') expect(f.menus.size).toBe(0);
}, 180_000);
