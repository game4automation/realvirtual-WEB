// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2665 P3. Public-only real-loader host; no Private registration or imports.
import { afterEach, expect, it, vi } from 'vitest';
vi.hoisted(() => { Object.defineProperty(globalThis, '__RV_RELEASED_GATES__', { value: ['robot.pointToolbar', 'robot.pointGizmo', 'robot.pointBinding'], configurable: true, writable: true }); });
import { cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { robotHoverWorld } from './helpers/robot-hover-world';
import ContextToolbar from '../src/core/hmi/ContextToolbar';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { USER_PAUSE_REASON } from '../src/core/engine/rv-constants';
import { setRobotGizmoRotation } from '../src/core/engine/rv-robot-gizmo-session';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { resetDynamicContexts } from '../src/core/hmi/ui-context-store';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import '../src/core/hmi/IKTargetQuickEdit';

const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup(); setRobotGizmoRotation(false);
  disposers.splice(0).reverse().forEach(dispose => dispose());
  releaseAllAxes(); setActiveEditTarget(null); setSceneStore(null as unknown as SceneStore);
  localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

it('Community with the P3 presentation gate open has no PLC toolbar action or teaser without Private registration', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointToolbar', 'robot.pointGizmo', 'robot.pointBinding']);
  setRobotGizmoRotation(false); resetDynamicContexts(); setOverlayVisible('tooltips', true);
  localStorage.setItem('rv-hover-menu-placement', 'bottom');

  // Use plan-2664's real viewer world: loading RobotIK installs the hover-menu
  // provider that contributes the point toolbar, as well as its UI descriptors.
  const world = await robotHoverWorld('hmi'), { viewer } = world;
  disposers.push(world.h.dispose);
  const store = new SceneStore(viewer); setSceneStore(store); disposers.push(() => store.dispose());
  for (const descriptor of createIkCommandDescriptors()) disposers.push(commandRegistry.register(descriptor));
  ensureUiPanelCommandsRegistered();
  await commandRegistry.preload(['ik.path.create', 'ik.robot.teach', 'ik.robot.goTo', 'ik.robot.jog', 'ik.robot.stop', 'ik.path.run', 'ik.target.remove', 'ui.panel.open', 'ui.panel.toggle']);
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  viewer.setSimulationPaused('nested-fixture', false);

  // Match pointFixture's rig and writable-document prerequisites for selection.
  const robot = world.robots[0], point = robot.getPaths()[0].targets[0];
  Object.assign(robot.node.userData.realvirtual.RobotIK, { a1: .1, a2: -.1, b: 0, c1: .5, c2: .7, c3: .7, c4: .1 });
  robot.invalidateKinematics();
  viewer.setSimulationPaused(USER_PAUSE_REASON, false);
  const snapshot = store.getSnapshot();
  vi.spyOn(store, 'getSnapshot').mockReturnValue({ ...snapshot, draft: snapshot.draft ?? {} as NonNullable<typeof snapshot.draft> });
  vi.spyOn(store, 'isTransient').mockReturnValue(false);
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as ProjectBackend);
  await commandRegistry.preload(['ik.target.teach', 'ik.target.insert', 'ik.target.reorder', 'ik.target.setInterpolation', 'ik.target.solve']);
  if (!viewer.getPlugin('ik-target-edit')) viewer.use(new IKTargetEditPlugin());
  await viewer.whenSceneReady();
  const targetPath = viewer.registry!.getPathForNode(point.node)!;
  viewer.selectionManager.select(targetPath);
  expect(ikEditStore.isActiveFor(viewer, targetPath)).toBe(true);
  await commandRegistry.preload(['ik.target.toggleParameters', 'ik.target.toggleSolutions'], viewer);
  expect(commandRegistry.enabled('ik.target.toggleParameters', { targetPath }, viewer)).toBe(true);

  render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}><ContextToolbar viewer={viewer} /></RVViewerProvider></ThemeProvider>);
  // Establish that the point toolbar actually rendered before checking absence.
  expect(await screen.findByRole('button', { name: 'Edit parameters' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Name for PLC…' })).toBeNull();
  expect(screen.queryByText(/upgrade|commercial|unlock.*PLC/i)).toBeNull();
}, 180_000);
