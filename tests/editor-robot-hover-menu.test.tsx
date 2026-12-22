// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2520 phase 6: the robot hover menu in the asset editor offers the same entries as in the
 * planner (tests/robot-hover-menu.test.tsx) and every refusal reason comes from the shared command
 * gate, never from the menu. A separate file because the editor fixture is an authoring load
 * (preserveHierarchy, exact leaf-mesh picks, edit target + test-run lock), not the baked
 * hmi/planner world of robotHoverWorld.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { authoringRailFixture, INITIAL } from './helpers/external-axis-authoring-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { ObjectHoverState } from '../src/hooks/use-hover';
import HoverMenuLayer from '../src/core/hmi/HoverMenuLayer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';
import { robotCommandRefusal } from '../src/core/hmi/robot-command-gates';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { robotHoverContextOf } from '../src/core/engine/rv-robot-hover-context';
import { robotPreview, type RobotPreviewPort } from '../src/core/engine/rv-robot-preview-port';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { stopAllRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { resetDynamicContexts } from '../src/core/hmi/ui-context-store';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { robotPointDocumentRefusal } from '../src/features/robot-quick-program.body';

let hovered: ObjectHoverState | null = null;
vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => hovered }));
const disposers: Array<() => void> = [];
beforeEach(() => { hovered = null; resetDynamicContexts(); setOverlayVisible('tooltips', true); });
afterEach(() => {
  cleanup(); robotPreview.current = undefined; stopAllRobotManualMotions();
  setActiveAssetContext(null); setActiveEditTarget(null);
  disposers.splice(0).reverse().forEach(dispose => dispose());
  setSceneStore(null as unknown as SceneStore); releaseAllAxes(); resetSlotAuthority(); resetExternalAxisLinks();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});

const NO_TEST_RUN = 'Start the test run to run the path', TEACH_LOCKED = 'Stop the test run to teach';

async function fixture() {
  const f = await authoringRailFixture(false, 'Fixed'), { viewer, registry, robot, path, target } = f;
  disposers.push(f.boot.h.dispose);
  // The authoring load itself activated the feature (prescan of the RobotIK component); no explicit ensure before this point.
  expect(viewer.features.isActive('robot-quick-program')).toBe(true);
  viewer.setSimulationPaused('nested-fixture', false);
  applyAnglesToDrives(robot, INITIAL);
  const store = new SceneStore(viewer); setSceneStore(store); disposers.push(() => store.dispose());
  for (const d of createIkCommandDescriptors()) disposers.push(commandRegistry.register(d));
  ensureUiPanelCommandsRegistered();
  await commandRegistry.preload(['ik.path.create', 'ik.robot.teach', 'ik.robot.goTo', 'ik.robot.jog', 'ik.robot.stop', 'ik.path.run', 'ik.target.remove', 'ui.panel.open', 'ui.panel.toggle']);
  await viewer.features.ensure('robot-quick-program', 'command:ik.robot.jog');
  const doc = scratchAssetDocument(viewer, 'Editor hover'); disposers.push(() => doc.dispose());
  const edit: EditTarget = { available: true, persistsTo: 'asset', assetDocument: doc,
    setField() {}, unsetField() {}, async withTransaction(_label, fn) { await fn(); } };
  // The real document rule (test-run lock, Save decision), exactly as editor-robot-teach.test.ts wires it.
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as ProjectBackend);
  vi.spyOn(pointEditorDocument, 'refusal').mockImplementation(robotPointDocumentRefusal);
  const runtimeTest = vi.spyOn(viewer.runtime, 'isEditorTestActive', 'get').mockReturnValue(false);
  const provider: RobotPreviewPort = { available: r => r === robot, jog: vi.fn(), goTo: vi.fn(), stop: vi.fn(), reset: vi.fn() };
  /** The editor in one of its two states; the preview provider is installed like the editor tools do. */
  const editor = (testRun: boolean) => {
    setActiveEditTarget(edit); setActiveAssetContext({ viewer, doc });
    robotPreview.current = provider;
    // A preview needs no Play; the test run needs it (the commands' own checks).
    viewer.setSimulationPaused('preview', !testRun);
    if (testRun && !doc.lockOwner) expect(doc.tryLock('test-run')).not.toBeNull();
    runtimeTest.mockReturnValue(testRun);
    hoverMenuFor(viewer).changed();
  };
  // The editor resolves exact leaf meshes (instance pick index): hover the robot's Body mesh, a point via its marker owner.
  const leaf = robot.node.getObjectByName('Body')!;
  expect(leaf).toBeTruthy(); expect(registry.getPathForNode(leaf)).toBeTruthy();
  const hover = (contentNode = leaf) => {
    hovered = { node: contentNode, contentNode, nodeType: contentNode === target.node ? 'IKTarget' : 'Unknown',
      nodePath: registry.getPathForNode(contentNode)!, pointer: { x: 180, y: 260 }, mesh: contentNode, hitPoint: null };
    viewer.emit('object-hover', hovered);
  };
  const view = () => <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}><HoverMenuLayer viewer={viewer} /></RVViewerProvider></ThemeProvider>;
  const menus = hoverMenuFor(viewer);
  /** Every offered entry with the answer of ITS command: the menu has no refusal rule of its own. */
  const offered = () => {
    const ctx = { ...hovered!, viewer } as HoverMenuContext;
    return menus.applicable(ctx).map(e => ({ label: e.label as string, id: e.command.id,
      enabled: commandRegistry.enabled(e.command.id, e.command.args(ctx), viewer) }));
  };
  return { ...f, doc, editor, hover, view, offered, leaf,
    robotPath: registry.getPathForNode(robot.node)!, pathPath: registry.getPathForNode(path.node)!, targetPath: registry.getPathForNode(target.node)! };
}

describe('robot hover menu in the asset editor', () => {
  it('resolves the robot from a hovered leaf mesh and the point from its marker owner', async () => {
    const f = await fixture();
    const robotHit = robotHoverContextOf(f.registry, { contentNode: f.leaf, node: f.leaf });
    expect(robotHit?.robot).toBe(f.robot); expect(robotHit?.point).toBeUndefined();
    const pointHit = robotHoverContextOf(f.registry, { contentNode: f.target.node, node: f.target.node });
    expect(pointHit?.robot).toBe(f.robot); expect(pointHit?.point).toBe(f.target);
  }, 180_000);

  it('editor without test run: preview motion and teaching offered, Run refused with the shared reason', async () => {
    const f = await fixture(); f.editor(false);
    f.hover(); render(f.view());
    const run = `Run ${f.path.node.name}`, teach = `Teach point — ${f.path.node.name}`;
    const rows = f.offered();
    // Same entries, same order as the planner list (robot-hover-menu.test.tsx).
    expect(rows.map(r => [r.label, r.id])).toEqual([[run, 'ik.path.run'], ['Home', 'ik.robot.goTo'], ['Jog', 'ik.robot.jog'], ['Rotate', 'ik.robot.toggleRotation'],
      ['New path', 'ik.path.create'], [teach, 'ik.robot.teach'], ['Reachability: unknown', 'ik.path.check'], ['Export program', 'ui.panel.toggle']]);
    const by = (label: string) => rows.find(r => r.label === label)!.enabled;
    expect(by('Home')).toBe(true); expect(by('Jog')).toBe(true); expect(by(teach)).toBe(true);
    expect(by('New path')).toBe(true);
    expect(by(run)).toEqual({ reason: NO_TEST_RUN });
    expect(NO_TEST_RUN).toBe(robotCommandRefusal('path-run', f.viewer));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Home' })).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Jog' })).toBeTruthy();
    expect(screen.getByRole('button', { name: teach })).toBeTruthy();
    // Since plan-2459 J1 (main 0063b95fb, 2026-11-27) a paused Run stays visible, disabled, with the
    // command's reason; the preview editor is paused ('preview'), so Run explains the test run.
    const runButton = screen.getByRole('button', { name: run });
    expect(runButton.hasAttribute('disabled')).toBe(true);
    expect(runButton.getAttribute('aria-description')).toBe(NO_TEST_RUN);
    expect(screen.getByRole('toolbar', { name: `Object actions: ${f.robot.node.name} · ${f.path.node.name}` })).toBeTruthy();
    // Opening the menu moved nothing and wrote nothing.
    expect(f.doc.document.opCount).toBe(0);
  }, 180_000);

  it('editor test run: Run, Jog and Home offered, Teach hidden with the shared reason', async () => {
    const f = await fixture(); f.editor(true);
    f.hover(); render(f.view());
    const run = `Run ${f.path.node.name}`;
    const rows = f.offered();
    expect(rows.map(r => [r.label, r.id])).toEqual([[run, 'ik.path.run'], ['Home', 'ik.robot.goTo'], ['Jog', 'ik.robot.jog'], ['Rotate', 'ik.robot.toggleRotation'],
      ['Reachability: unknown', 'ik.path.check'], ['Export program', 'ui.panel.toggle']]);
    for (const label of [run, 'Home', 'Jog']) expect(rows.find(r => r.label === label)!.enabled, label).toBe(true);
    await waitFor(() => expect(screen.getByRole('button', { name: run })).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Home' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Jog' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Teach point/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New path' })).toBeNull();
    // The hidden entry's command gives the very reason the gate states.
    const teachArgs = { robotPath: f.robotPath, pathPath: f.pathPath };
    expect(commandRegistry.enabled('ik.robot.teach', teachArgs, f.viewer)).toEqual({ reason: TEACH_LOCKED });
    expect(TEACH_LOCKED).toBe(robotCommandRefusal('teach', f.viewer));
  }, 180_000);

  it('point menu: Move robot here and Remove from path outside a test run, only the move during it', async () => {
    const f = await fixture(); f.editor(false);
    f.hover(f.target.node);
    expect(f.offered().map(r => [r.label, r.id, r.enabled])).toEqual([
      ['Move robot here', 'ik.robot.goTo', true], ['Remove from path', 'ik.target.remove', true]]);
    f.editor(true);
    expect(f.offered().map(r => [r.label, r.id, r.enabled])).toEqual([['Move robot here', 'ik.robot.goTo', true]]);
    expect(commandRegistry.enabled('ik.target.remove', { pathPath: f.pathPath, index: 0, keepNode: true }, f.viewer))
      .toEqual({ reason: TEACH_LOCKED });
  }, 180_000);
});
