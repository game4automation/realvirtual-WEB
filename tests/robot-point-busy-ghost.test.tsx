// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { userEvent } from '@vitest/browser/context';
import { cleanup, render, screen } from '@testing-library/react';
import { BoxGeometry, LineSegments, Matrix4, Mesh, MeshBasicMaterial, Object3D, Quaternion, Vector3 } from 'three';
import { RaycastManager } from '../src/core/engine/rv-raycast-manager';
import { GizmoOverlayManager } from '../src/core/engine/rv-gizmo-manager';
import { IKPathVisualizerPlugin } from '../src/plugins/ik-path-visualizer-plugin';
import { BootController } from '../src/core/viewer/rv-viewer-boot';
import { RVViewer } from '../src/core/rv-viewer';
import { activate as activateRobotTools } from '../src/features/robot-quick-program.body';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { bakeAndPlace, group, uberMesh, withComponent } from './fixtures/bake-fixture';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { dispatchCanvasClick, dispatchCanvasHover } from './helpers/canvas-click';
import { pointEditorDocument, setRobotManualActive } from '../src/core/engine/rv-robot-point-editor';
import { axisOwner, claimAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { stopRobotMotion } from '../src/core/engine/rv-robot-manual-motion';
import { ikSolverRegistry, type SerialChainParams } from '../src/core/engine/rv-ik-solver';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { externalAxisHooks, notifyExternalAxisLinksChanged, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { targetEdit } from '../src/core/hmi/rv-ik-target-edit-external';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { popoverContentRegistry, popoverStore } from '../src/core/hmi/popover-store';
import '../src/core/hmi/IKTargetQuickEdit';
import { getOverlaySnapshot, isOverlayVisible, setOverlayVisible, subscribeOverlayVisibility } from '../src/core/overlay-visibility-store';
import { drawnRobotPoints, drawnRobotPathLines } from '../src/core/engine/rv-robot-tools-port';
import { installPlannerPickFilter, pickRobotForPath } from '../src/core/engine/rv-planner-pick-filter';
import { MeasurementPlugin } from '../src/plugins/measurement-plugin';
import { AnnotationPlugin } from '../src/plugins/annotation-plugin';
import { CanvasInteractionManager } from '../src/plugins/layout-planner/canvas-interaction';
import { canvasPointerTools } from '../src/core/engine/rv-canvas-pointer-tools';
import { RobotJog } from '../src/core/engine/rv-robot-jog';
import { DriveAxisGizmoPlugin } from '../src/plugins/drive-axis-gizmo-plugin';
import { getDriveDragDriver, setDriveDragDriver } from '../src/core/engine/drive-drag-driver';
import { PathPointGhostSession } from '../src/core/engine/rv-path-point-ghost-session';

vi.mock('../src/hooks/use-viewer', () => ({ useViewer: () => ({}), useOptionalViewer: () => null }));
const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup(); disposers.splice(0).reverse().forEach(off => off());
  releaseAllAxes(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  ikEditStore.clear(); popoverStore.hide(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  vi.useRealTimers();
});
// Vitest otherwise derives each Playwright action timeout from the remaining
// test deadline. Give each call a budget as well as time for both CDP steps.
const REAL_ACTION_TIMEOUT = 10_000;
const REAL_INPUT_TIMEOUT = 30_000;
const stored = [21, 22, 23, 24, 25, 26];
function rig() {
  for (const category of ['robot-paths', 'gizmos'] as const) {
    const previous = isOverlayVisible(category);
    setOverlayVisible(category, true);
    disposers.push(() => setOverlayVisible(category, previous));
  }
  const previousTools = robotTools.current;
  disposers.push(() => { robotTools.current = previousTools; });
  const r = robotEditorRig(2); disposers.push(r.dispose);
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  const a = r.robots[0]; a.target.AxisPos = [...stored];
  for (const drive of a.drives) drive.TargetSpeed = 10;
  a.target.WaitForSeconds = 100;
  const solve = vi.fn(() => [{ angles: [...stored], reachable: true }]);
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveCobot: solve });
  const create = vi.spyOn(robotTools.current!, 'solutionGhost');
  const point = r.registry.getPathForNode(a.target.node)!;
  return { ...r, a, solve, create, point };
}
function driveState(drives: RVDrive[]) {
  return drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite, d.isRunning,
    d.node.position.toArray(), d.node.quaternion.toArray(), axisOwner(d)]);
}
function overlay(r: ReturnType<typeof rig>) {
  return r.scene.getObjectByName('__rvRobotGhost')!;
}
function start(r: ReturnType<typeof rig>) {
  r.a.path.startPath(); r.a.path.fixedUpdate(.01);
  for (const d of r.a.drives) d.update(.01);
  r.tick(.01); r.frame();
  expect(r.a.path.PathIsActive).toBe(true);
}

// B1/B5: written before the migration. The old busy route never selects the shared session.
it.each(['Stop', 'deselect', 'model clear', 'dispose'] as const)(
  'shared point session owns the IK busy preview through %s', mode => {
    const r = rig(); start(r);
    const session = robotTools.pointGhost!.session(r.scene);
    const select = vi.spyOn(session, 'select'), frame = vi.spyOn(session, 'frame');
    const before = driveState(r.a.drives), claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
    r.select(r.point);
    expect(session).toBeInstanceOf(PathPointGhostSession);
    expect(select).toHaveBeenCalledWith(r.a.target.node);
    expect(session.ghost.root).toBe(overlay(r));
    expect(session.ghost.state).toBe('reachable');
    expect(driveState(r.a.drives)).toEqual(before);
    expect(claim).not.toHaveBeenCalled();
    for (let i = 0; i < 20; i++) {
      r.a.path.fixedUpdate(.01); r.a.drives.forEach(d => d.update(.01)); r.tick(.01); r.frame();
    }
    expect(frame).toHaveBeenCalled();
    expect(r.a.path.PathIsActive).toBe(true);
    expect(r.a.drives.some((d, i) => d.currentPosition !== before[i][0])).toBe(true);
    const ghost = session.ghost;
    if (mode === 'Stop') { stopRobotMotion(r.a.robot); r.tick(.01); r.frame(); }
    else if (mode === 'deselect') r.select();
    else if (mode === 'model clear') r.clear();
    else r.plugin.dispose();
    expect(ghost.state).toBe('hidden');
    if (mode === 'Stop' || mode === 'deselect') {
      expect(ghost.root.visible).toBe(false);
      expect(ghost.root.parent).toBe(r.scene);
      expect(ghost.disposed).toBe(false);
    } else {
      expect(ghost.root.parent).toBeNull();
      expect(ghost.disposed).toBe(true);
      expect(ghost.root.children).toHaveLength(0);
    }
    const update = vi.spyOn(ghost, 'update'), show = vi.spyOn(ghost, 'showPoses');
    expect(session.frame()).toBe('idle');
    expect(update).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  },
);

// Written before production changes. Baseline activation only calls solveDisplay;
// it never calls the solutionGhost factory for a running robot (expected RED).
it('selecting a running path point shows its solved FK pose without claims or drive writes, and the path advances', () => {
  const r = rig(); start(r);
  const before = driveState(r.a.drives), claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
  const writes = r.a.drives.map(d => vi.spyOn(d, 'applyToNode'));
  r.select(r.point);
  expect(r.create).toHaveBeenCalledTimes(1);
  const ghost = overlay(r); expect(ghost.visible).toBe(true);
  const fk = chainFk(r.a.robot.getJointChain()!, stored);
  fk.frames.forEach((frame, i) => {
    const expected = new Matrix4().compose(new Vector3(...frame.pos), new Quaternion(...frame.quat), new Vector3(1, 1, 1));
    ghost.getObjectByName(`J${i}`)!.matrixWorld.elements.forEach((value, j) => expect(value).toBeCloseTo(expected.elements[j], 8));
  });
  expect(driveState(r.a.drives)).toEqual(before);
  expect(r.a.drives.every(d => axisOwner(d) === null)).toBe(true);
  expect(claim).not.toHaveBeenCalled(); for (const write of writes) expect(write).not.toHaveBeenCalled();
  const solves = r.solve.mock.calls.length;
  for (let i = 0; i < 20; i++) { r.a.path.fixedUpdate(.01); r.a.drives.forEach(d => d.update(.01)); r.tick(.01); r.frame(); }
  expect(r.a.path.PathIsActive).toBe(true);
  expect(r.a.drives.some((d, i) => d.currentPosition !== before[i][0])).toBe(true);
  expect(r.solve).toHaveBeenCalledTimes(solves);
});

it.each(['playing idle', 'after Stop'] as const)('%s: selecting a free robot point poses the real arm without a ghost', mode => {
  const r = rig();
  if (mode === 'after Stop') { start(r); stopRobotMotion(r.a.robot); }
  r.setPaused(mode === 'after Stop');
  r.select(r.point);
  expect(r.a.drives.map(d => d.currentPosition)).toEqual(stored);
  expect(r.a.drives.every(d => axisOwner(d) !== null)).toBe(true);
  expect(r.create).not.toHaveBeenCalled();
});

it.each(['marker click', 'point window activation'] as const)('%s uses the busy point ghost route', async mode => {
  const r = rig(); start(r); r.select(r.registry.getPathForNode(r.a.robot.node)!);
  const before = driveState(r.a.drives);
  if (mode === 'point window activation') r.probe.activate(r.probe.candidates[0]);
  else {
    installMarkerPicking(r);
    await clickMarker(r);
  }
  expect(overlay(r).visible).toBe(true);
  expect(popoverStore.getSnapshot()).toBeNull();
  expect(driveState(r.a.drives)).toEqual(before);
}, REAL_INPUT_TIMEOUT);

/** Real IKTargets have no pickable geometry. The overlay is a screen-space handle. */
function installMarkerPicking(r: ReturnType<typeof rig>, lateTools = false) {
  // Distinct pixels, as in the demo's different robot cells.
  r.robots[1].target.node.position.set(-2, .3, .4);
  r.scene.updateMatrixWorld(true);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 200;
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:200px;height:200px;z-index:1000';
  document.body.append(canvas);
  Object.assign(r.viewer.renderer, { domElement: canvas });
  const manager = new RaycastManager({ domElement: canvas }, () => r.viewer.camera, r.scene, r.registry,
    { highlight() {}, clear() {} } as never, { emit() {} });
  manager.enableHoverType('IKTarget', true); manager.enableHoverType('RobotIK', true);
  manager.enableHoverType('LayoutObject', true);
  manager.addAncestorOverride(node => node === r.a.target.node ? r.a.robot.node : null);
  r.viewer.raycastManager = manager;
  const gizmos = new GizmoOverlayManager(r.scene, () => manager);
  // Match the real model: keep the drawn overlay, but give the pipeline no marker mesh.
  const create = gizmos.create.bind(gizmos);
  vi.spyOn(gizmos, 'create').mockImplementation((node, opts) => create(node, { ...opts, excludeFromRaycast: true }));
  Object.assign(r.viewer, { gizmoManager: gizmos });
  // Use the production pointerup selection handler, including its down bookkeeping.
  const domAbort = new AbortController();
  const boot = new BootController(r.viewer);
  // Context-menu picking/vibration is outside this rig. Still complete the timer
  // callback and cancellation lifecycle, including synthetic touch events.
  const longPress = vi.fn(() => boot._cancelLongPress());
  Object.assign(r.viewer, { _domAbort: domAbort, _clickChartMode: () => false,
    _raycastForRVNode: () => null, _bootController: boot, cancelLongPress: RVViewer.prototype.cancelLongPress, _handleLongPress: longPress,
    userActivity: { markUserInput() {} }, clearFocus() {},
    webLabelManager: { tryOpenLink: () => false, labelAt: () => null, linkedCount: 0 },
    clickFromHit: RVViewer.prototype.clickFromHit });
  Object.assign(r.viewer.selectionManager, { clear: () => r.select() });
  boot._bindCanvasEvents(canvas);
  const tools = robotTools.current;
  if (lateTools) robotTools.current = undefined;
  const visualizer = new IKPathVisualizerPlugin(); visualizer.init(r.viewer);
  // No private selection injection: a cold scene must draw every robot's markers.
  r.select();
  if (lateTools) {
    activateRobotTools(r.viewer);
    vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
    // rig() observes this factory for the busy assertions.
    r.create = vi.spyOn(robotTools.current!, 'solutionGhost');
  } else robotTools.current = tools;
  r.scene.updateMatrixWorld(true);
  disposers.push(() => {
    boot._cancelLongPress();
    visualizer.dispose(); gizmos.destroy(); manager.dispose(); canvas.remove(); domAbort.abort();
    const host = r.viewer as unknown as Record<string, EventListener>;
    document.removeEventListener('keydown', host._isolateEscapeHandler, true);
    document.removeEventListener('keydown', host._activityKeyHandler, true);
    document.removeEventListener('visibilitychange', host._visibilityHandler);
  });
  return { manager, visualizer, gizmos, boot, longPress };
}

it('the boot rig handles an unclaimed touch long press and cancels its next touch timer on release', () => {
  vi.useFakeTimers();
  const r = rig(), { longPress } = installMarkerPicking(r);
  const canvas = r.viewer.renderer.domElement;
  const pointer = { clientX: 10, clientY: 190, pointerId: 80, pointerType: 'touch', button: 0, bubbles: true };
  expect(robotTools.current!.pointMarkers.pick(pointer)).toBeNull();
  canvas.dispatchEvent(new PointerEvent('pointerdown', pointer));
  vi.advanceTimersByTime(501);
  expect(longPress).toHaveBeenCalledTimes(1);
  canvas.dispatchEvent(new PointerEvent('pointerup', pointer));
  canvas.dispatchEvent(new PointerEvent('pointerdown', pointer));
  canvas.dispatchEvent(new PointerEvent('pointerup', pointer));
  vi.advanceTimersByTime(501);
  expect(longPress).toHaveBeenCalledTimes(1);
});

it.each(['fresh touch', 'interrupted touch'] as const)(
  '%s: a claimed marker suppresses the viewer long press while held', mode => {
  vi.useFakeTimers();
  const r = rig(), { longPress } = installMarkerPicking(r);
  const canvas = r.viewer.renderer.domElement;
  const pointer = { ...markerPointer(r), pointerId: 81, pointerType: 'touch', button: 0, bubbles: true, cancelable: true };
  if (mode === 'interrupted touch') {
    // A previous canvas down lost its release before the marker took ownership.
    canvas.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, clientX: 10, clientY: 190 }));
    vi.advanceTimersByTime(250);
  }
  canvas.dispatchEvent(new PointerEvent('pointerdown', pointer));
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  vi.advanceTimersByTime(501);
  expect(longPress).not.toHaveBeenCalled();
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  canvas.dispatchEvent(new PointerEvent('pointerup', pointer));
});

it('disposing the boot rig cancels an outstanding touch long press', () => {
  vi.useFakeTimers();
  const r = rig(), { longPress } = installMarkerPicking(r);
  r.viewer.renderer.domElement.dispatchEvent(new PointerEvent('pointerdown', {
    clientX: 10, clientY: 190, pointerId: 82, pointerType: 'touch', button: 0, bubbles: true,
  }));
  // Run the same disposer afterEach uses, before advancing beyond the threshold.
  disposers.pop()!();
  vi.advanceTimersByTime(501);
  expect(longPress).not.toHaveBeenCalled();
});

function clickPixel(r: ReturnType<typeof rig>, pointer: { clientX: number; clientY: number }) {
  dispatchCanvasClick(r.viewer.renderer.domElement, pointer);
}

// Only three smoke cases use CDP input: the stopped first marker click and
// the normal/planner-main-model robot mesh clicks. Other cases use the full
// dispatched sequence above so parallel files cannot starve a Playwright action.
async function realClickPixel(r: ReturnType<typeof rig>, pointer: { clientX: number; clientY: number }) {
  const canvas = r.viewer.renderer.domElement, rect = canvas.getBoundingClientRect();
  const position = { x: pointer.clientX - rect.left, y: pointer.clientY - rect.top };
  // The Playwright provider scales position IN PLACE for the tester iframe.
  // Sharing it with click scales twice and misses narrow baked robot links.
  await userEvent.hover(canvas, { position: { ...position }, timeout: REAL_ACTION_TIMEOUT });
  // Playwright provider input: pointerdown, mousedown, pointerup, mouseup, click.
  await userEvent.click(canvas, { position: { ...position }, timeout: REAL_ACTION_TIMEOUT });
}
async function clickMarker(r: ReturnType<typeof rig>, node = r.a.target.node, offset = 0) {
  const pointer = markerPointer(r, node);
  await clickPixel(r, { ...pointer, clientX: pointer.clientX + offset });
}

function drawnPath(r: ReturnType<typeof rig>) {
  const markers = [...drawnRobotPoints].filter(([handle]) => r.scene.getObjectById(handle.root.id));
  const lines = [...drawnRobotPathLines.keys()].filter(line => line.parent === r.scene);
  return { markers, lines };
}

it('Robot paths OFF with no selection hides every path, releases the cursor and ignores a marker click', async () => {
  const r = rig(); installMarkerPicking(r);
  const { markers, lines } = drawnPath(r);
  expect(markers).toHaveLength(2); expect(lines).toHaveLength(2);
  expect(getOverlaySnapshot().present.map(c => c.id)).toContain('robot-paths');
  const pointer = markerPointer(r);
  dispatchCanvasHover(r.viewer.renderer.domElement, pointer);
  expect(r.viewer.renderer.domElement.style.cursor).toBe('pointer');
  setOverlayVisible('robot-paths', false);
  expect(markers.every(([handle]) => !handle.root.visible)).toBe(true);
  expect(lines.every(line => !line.visible)).toBe(true);
  expect(r.viewer.renderer.domElement.style.cursor).not.toBe('pointer');
  await clickMarker(r);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBeNull();
  expect(ikEditStore.getSnapshot()).toBeNull();
}, REAL_INPUT_TIMEOUT);

it('Robot paths ON again preserves selection and handles the first marker click', async () => {
  const r = rig(); installMarkerPicking(r);
  const { markers, lines } = drawnPath(r);
  setOverlayVisible('robot-paths', false);
  expect(markers.every(([handle]) => !handle.root.visible)).toBe(true);
  expect(lines.every(line => !line.visible)).toBe(true);
  const selection = r.viewer.selectionManager.getSnapshot();
  setOverlayVisible('robot-paths', true);
  expect(r.viewer.selectionManager.getSnapshot()).toBe(selection);
  expect(markers.every(([handle]) => handle.root.visible)).toBe(true);
  expect(lines.every(line => line.visible)).toBe(true);
  expect(drawnPath(r).markers).toEqual(markers);
  await clickMarker(r);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
}, REAL_INPUT_TIMEOUT);

it.each([true, false])('Robot paths OFF hides selected robots with Gizmos %s', async gizmos => {
  const r = rig(); installMarkerPicking(r);
  r.select(r.registry.getPathForNode(r.a.robot.node)!);
  setOverlayVisible('gizmos', gizmos);
  setOverlayVisible('robot-paths', false);
  const { markers, lines } = drawnPath(r);
  expect(markers.every(([h]) => !h.root.visible)).toBe(true);
  expect(lines.every(line => !line.visible)).toBe(true);
  expect(robotTools.current!.pointMarkers.pick(markerPointer(r))).toBeNull();
  await clickMarker(r);
  expect(ikEditStore.getSnapshot()).toBeNull();
}, REAL_INPUT_TIMEOUT);

it('Robot paths OFF closes an active point edit and its preview', async () => {
  const r = rig(); installMarkerPicking(r);
  await clickMarker(r);
  expect(ikEditStore.getSnapshot()).not.toBeNull();
  setOverlayVisible('robot-paths', false);
  expect(ikEditStore.getSnapshot()).toBeNull();
  expect(robotTools.current!.pointMarkers.pick(markerPointer(r))).toBeNull();
});

it('overlay toggles notify and sync paths once without rebuilding or solving', () => {
  const r = rig();
  // Install the spy before the visualizer subscribes the bound syncPaths callback.
  const sync = vi.spyOn(robotTools.current!.pointMarkers, 'syncPaths');
  const dirty = vi.fn(); Object.assign(r.viewer, { markRenderDirty: dirty });
  installMarkerPicking(r);
  const { markers, lines } = drawnPath(r);
  const notify = vi.fn(); disposers.push(subscribeOverlayVisibility(notify));
  for (const visible of [false, true, false, true]) {
    sync.mockClear(); dirty.mockClear(); notify.mockClear(); r.solve.mockClear();
    const selection = r.viewer.selectionManager.getSnapshot();
    const version = getOverlaySnapshot().version;
    setOverlayVisible('robot-paths', visible);
    expect(sync).toHaveBeenCalledTimes(1); expect(dirty).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(getOverlaySnapshot().version).toBe(version + 1);
    expect(r.solve).not.toHaveBeenCalled();
    expect(r.viewer.selectionManager.getSnapshot()).toBe(selection);
    expect(drawnPath(r)).toEqual({ markers, lines });
    expect(markers.every(([handle]) => handle.root.visible === visible)).toBe(true);
    expect(lines.every(line => line.visible === visible)).toBe(true);
    setOverlayVisible('robot-paths', visible);
    expect(sync).toHaveBeenCalledTimes(1); expect(notify).toHaveBeenCalledTimes(1);
  }
});

it('honors a hidden Robot paths preference when tools arrive after the visuals, and balances repeated toggles and teardown', async () => {
  const r = rig(); robotTools.current = undefined;
  setOverlayVisible('robot-paths', false);
  const { visualizer, gizmos } = installMarkerPicking(r);
  const { markers, lines } = drawnPath(r);
  expect(markers.every(([handle]) => !handle.root.visible)).toBe(true);
  expect(lines.every(line => !line.visible)).toBe(true);
  activateRobotTools(r.viewer);
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  for (let i = 0; i < 3; i++) {
    setOverlayVisible('robot-paths', true);
    expect(markers.every(([handle]) => handle.root.visible)).toBe(true);
    expect(lines.every(line => line.visible)).toBe(true);
    setOverlayVisible('robot-paths', false);
    expect(markers.every(([handle]) => !handle.root.visible)).toBe(true);
    expect(lines.every(line => !line.visible)).toBe(true);
    expect(drawnPath(r).markers).toHaveLength(2);
  }
  // Shape rebuilds must leave the picker looking at the current hidden roots.
  gizmos.setGlobalShapeOverride('sphere-edges');
  await clickMarker(r);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBeNull();
  visualizer.onDeactivate();
  expect(drawnPath(r).markers).toHaveLength(0); expect(drawnPath(r).lines).toHaveLength(0);
  expect(getOverlaySnapshot().present.map(c => c.id)).not.toContain('robot-paths');
  visualizer.onActivate(r.viewer);
  expect(drawnPath(r).markers).toHaveLength(2);
  setOverlayVisible('robot-paths', true);
  await clickMarker(r);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  visualizer.onModelCleared();
  expect(drawnPath(r).markers).toHaveLength(0); expect(drawnPath(r).lines).toHaveLength(0);
  setOverlayVisible('robot-paths', false);
  expect(drawnPath(r).markers).toHaveLength(0);
}, REAL_INPUT_TIMEOUT);

it('finds markers built before RobotTools arrives without another selection or visual rebuild', async () => {
  const r = rig();
  robotTools.current = undefined;
  const { visualizer } = installMarkerPicking(r);
  // Select through the public selection event while the lazy body is absent.
  r.select(r.registry.getPathForNode(r.a.robot.node)!);
  const shown = (visualizer as unknown as { shown: Map<unknown, unknown> }).shown;
  const visual = shown.get(r.a.path);
  expect(visual).toBeDefined();
  activateRobotTools(r.viewer);
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  dispatchCanvasHover(r.viewer.renderer.domElement, markerPointer(r));
  expect(r.viewer.renderer.domElement.style.cursor).toBe('pointer');
  expect(shown.get(r.a.path)).toBe(visual);
  await clickMarker(r);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
}, REAL_INPUT_TIMEOUT);

it.each(['shape rebuilt', 'reactivated', 'content rebuilt'] as const)(
  '%s: the picker reads the current drawn handles after late RobotTools arrival', async mode => {
  const r = rig(), { gizmos, visualizer } = installMarkerPicking(r, true);
  if (mode === 'shape rebuilt') gizmos.setGlobalShapeOverride('sphere-edges');
  if (mode === 'reactivated') { visualizer.onDeactivate(); visualizer.onActivate(r.viewer); }
  if (mode === 'content rebuilt') { r.emit('layout-content-added', {}); await Promise.resolve(); }
  await clickMarker(r);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  expect(ikEditStore.getSnapshot()?.path).toBe(r.point);
}, REAL_INPUT_TIMEOUT);

it('keeps the lazy press listeners across model clear and removes them when the editor is disposed', async () => {
  const r = rig(), { visualizer } = installMarkerPicking(r);
  r.clear(); visualizer.onModelCleared(); r.select();
  await clickMarker(r);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  const press = vi.spyOn(robotTools.current!.pointMarkers, 'press');
  r.plugin.dispose(); visualizer.dispose();
  r.viewer.renderer.domElement.dispatchEvent(new PointerEvent('pointerdown', {
    ...markerPointer(r), pointerId: 99, button: 0, bubbles: true,
  }));
  expect(press).not.toHaveBeenCalled();
}, REAL_INPUT_TIMEOUT);

it('owns marker down, up and click even when another canvas consumer selects robot geometry on release', async () => {
  const r = rig(); installMarkerPicking(r);
  r.select(r.registry.getPathForNode(r.a.robot.node)!);
  expect(robotTools.current!.pointMarkers.pick(markerPointer(r))).toBe(r.a.target.node);
  const canvas = r.viewer.renderer.domElement;
  const competing = vi.fn(() => r.select(r.registry.getPathForNode(r.a.robot.node)!));
  const lateClick = vi.fn(() => r.viewer.clickFromHit({ path: r.registry.getPathForNode(r.a.robot.node)! }));
  // Release/click consumers must receive neither half of a claimed handle gesture.
  for (const type of ['pointerdown', 'pointerup', 'click']) canvas.addEventListener(type, competing);
  canvas.addEventListener('click', lateClick);
  // Observe dispatches too: a down-only helper would falsely satisfy the claim
  // assertions without ever challenging the release/click selection override.
  const dispatch = vi.spyOn(canvas, 'dispatchEvent');
  await clickMarker(r);
  expect(dispatch.mock.calls.map(([event]) => event.type)).toEqual([
    'pointermove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click',
  ]);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  expect(ikEditStore.getSnapshot()?.path).toBe(r.point);
  expect(competing).not.toHaveBeenCalled();
  expect(lateClick).not.toHaveBeenCalled();
  // The following ordinary canvas click still reaches the normal consumers.
  await clickPixel(r, { clientX: 10, clientY: 190 });
  expect(competing).toHaveBeenCalled();
  expect(lateClick).toHaveBeenCalledTimes(1);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.registry.getPathForNode(r.a.robot.node));
}, REAL_INPUT_TIMEOUT);

it('does not let the production viewer pointerup finish an older interrupted canvas press over a marker', async () => {
  const r = rig(); installMarkerPicking(r);
  const tools = robotTools.current;
  // While the body is absent the viewer sees down. Another tool consumes up,
  // leaving the viewer's real click bookkeeping armed; no private state is seeded.
  const consumeRelease = (e: Event) => e.stopImmediatePropagation();
  window.addEventListener('pointerup', consumeRelease, { capture: true, once: true });
  disposers.push(() => window.removeEventListener('pointerup', consumeRelease, true));
  robotTools.current = undefined;
  try { await clickMarker(r); } finally { robotTools.current = tools; }
  r.select(r.registry.getPathForNode(r.a.robot.node)!);
  expect(robotTools.current!.pointMarkers.pick(markerPointer(r))).toBe(r.a.target.node);
  // Round 4 stopped only down. The real viewer's up then re-picked empty
  // geometry (or the robot in the demo) and replaced the point selection.
  await clickMarker(r);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  expect(ikEditStore.getSnapshot()?.path).toBe(r.point);
}, REAL_INPUT_TIMEOUT);

it.each(['stopped', 'busy', 'stopped late tools', 'busy late tools'] as const)(
  'first marker click with no robot selected: %s selects the point directly', async mode => {
  const r = rig(); if (mode.startsWith('busy')) start(r);
  const targetPose = chainFk(r.a.robot.getJointChain()!, stored).tcp;
  r.a.target.node.position.fromArray(targetPose.pos); r.a.target.node.quaternion.fromArray(targetPose.quat);
  r.scene.updateMatrixWorld(true);
  const { manager } = installMarkerPicking(r, mode.includes('late tools'));
  expect(r.probe.candidates).toHaveLength(0);
  const projected = new Vector3().setFromMatrixPosition(r.a.target.node.matrixWorld).project(r.viewer.camera);
  const clientX = (projected.x + 1) * 100, clientY = (1 - projected.y) * 100;
  const hit = manager.raycastForRVNodeDetailed({ clientX, clientY });
  expect(hit).toBeNull();
  expect(r.a.target.node.children).toHaveLength(0);
  const before = driveState(r.a.drives);
  // The grab area extends beyond the drawn centre and needs no marker triangle.
  const pointer = { clientX: clientX + 30, clientY };
  if (mode === 'stopped') await realClickPixel(r, pointer); // Real-input smoke (1/3).
  else await clickPixel(r, pointer);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  expect(ikEditStore.getSnapshot()?.path).toBe(r.point);
  expect(popoverStore.getSnapshot()).toBeNull();
  if (mode.startsWith('stopped')) {
    expect(r.a.drives.map(d => d.currentPosition)).toEqual(stored);
    r.scene.updateMatrixWorld(true);
    const tcp = new Vector3().setFromMatrixPosition(r.a.drives.at(-1)!.node.matrixWorld);
    expect(tcp.distanceTo(new Vector3(...targetPose.pos)) * 1000).toBeLessThan(.001);
  }
  else { expect(overlay(r).visible).toBe(true); expect(driveState(r.a.drives)).toEqual(before); expect(r.a.path.PathIsActive).toBe(true); }
}, REAL_INPUT_TIMEOUT);

function markerPointer(r: ReturnType<typeof rig>, node = r.a.target.node) {
  const projected = new Vector3().setFromMatrixPosition(node.matrixWorld).project(r.viewer.camera);
  return { clientX: (projected.x + 1) * 100, clientY: (1 - projected.y) * 100 };
}

it('picks the nearest drawn marker across robots without a prior selection and restores its pointer cursor', async () => {
  const r = rig(); installMarkerPicking(r);
  const pointer = markerPointer(r, r.robots[1].target.node);
  dispatchCanvasHover(r.viewer.renderer.domElement, pointer);
  expect(r.viewer.renderer.domElement.style.cursor).toBe('pointer');
  await clickPixel(r, pointer);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.registry.getPathForNode(r.robots[1].target.node));
  dispatchCanvasHover(r.viewer.renderer.domElement, { clientX: 10, clientY: 190 });
  expect(r.viewer.renderer.domElement.style.cursor).not.toBe('pointer');
}, REAL_INPUT_TIMEOUT);

it('rejects distant markers before traversing their materials, retaining the nearby drawn-handle check', () => {
  const r = rig(); installMarkerPicking(r);
  const visits = drawnPath(r).markers.map(([handle]) => vi.spyOn(handle.root, 'traverse'));
  robotTools.current!.pointMarkers.pick({ clientX: 0, clientY: 0 });
  for (const visit of visits) expect(visit).not.toHaveBeenCalled();
  expect(robotTools.current!.pointMarkers.pick(markerPointer(r))).toBe(r.a.target.node);
  expect(visits.some(visit => visit.mock.calls.length > 0)).toBe(true);
});

it.each(['visualizer off', 'hidden marker', 'transparent marker', 'hidden target', 'hidden path', 'hidden robot',
  'behind camera', 'outside frustum', 'pointer blocked'] as const)('%s: an undrawn marker cannot steal a press', async mode => {
  const r = rig(), { visualizer, gizmos } = installMarkerPicking(r);
  const pointer = markerPointer(r);
  if (mode === 'visualizer off') visualizer.onDeactivate();
  if (mode === 'hidden marker') gizmos.setGlobalVisibility(false);
  if (mode === 'transparent marker') {
    const shown = (visualizer as unknown as { shown: Map<unknown, { markers: Array<{ update(o: { opacity: number }): void }> }> }).shown;
    for (const v of shown.values()) for (const marker of v.markers) marker.update({ opacity: 0 });
  }
  if (mode === 'hidden target') r.a.target.node.visible = false;
  if (mode === 'hidden path') r.a.path.node.visible = false;
  if (mode === 'hidden robot') r.a.robot.node.visible = false;
  if (mode === 'behind camera') r.a.target.node.position.copy(r.viewer.camera.position).multiplyScalar(2);
  if (mode === 'outside frustum') r.a.target.node.position.set(1000, 0, 0);
  if (mode === 'pointer blocked') Object.assign(r.viewer, { pointerPickBlocked: true });
  r.scene.updateMatrixWorld(true);
  await clickPixel(r, pointer);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBeNull();
  expect(ikEditStore.getSnapshot()).toBeNull();
}, REAL_INPUT_TIMEOUT);

// A Drive is the innermost baked pick owner. Planner promotion must not lose its RobotIK ancestor.
async function robotSurface(r: ReturnType<typeof rig>, manager: RaycastManager, placement = false) {
  const pointer = { clientX: 25, clientY: 170 };
  for (const a of r.robots) {
    const marker = markerPointer(r, a.target.node);
    expect(Math.hypot(pointer.clientX - marker.clientX, pointer.clientY - marker.clientY)).toBeGreaterThan(44);
  }
  const cameraWorld = r.viewer.camera.getWorldPosition(new Vector3());
  const centre = new Vector3(pointer.clientX / 100 - 1, 1 - pointer.clientY / 100, 0)
    .unproject(r.viewer.camera).sub(cameraWorld).normalize().multiplyScalar(2).add(cameraWorld);
  const uber = new RVUberMaterial(false), bake = new BakeRegistry(), asset = group('RobotAsset');
  const robot = withComponent(group('SurfaceRobot'), 'RobotIK');
  robot.position.copy(centre); robot.scale.setScalar(.2);
  const link = withComponent(group('Link'), 'Drive'); link.add(uberMesh(uber, 'mesh')); robot.add(link); asset.add(robot);
  const placed = await bakeAndPlace(asset, bake, { uber });
  const placementNode = group('Placement');
  const instancer = new PlacementInstancer({ bakeRegistry: () => bake, uber: () => uber, isWebGPU: () => false });
  if (placement) {
    bake.release(placed.instance); // only the materialized occurrence is live/pickable
    instancer.materialize(placementNode, placed.baked, { id: 'surface-placement', label: 'Placement', catalogId: 'surface-robot', pivot: false });
    r.scene.add(placementNode);
  } else r.scene.add(placed.template);
  const find = (name: string) => placement ? placementNode.getObjectByName(name)! : placed.node(name);
  r.scene.traverse(n => r.registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const robotNode = find('SurfaceRobot'), linkNode = find('Link');
  const instance = new RVRobotIK(robotNode), drive = new RVDrive(linkNode);
  const rootPath = r.registry.getPathForNode(robotNode)!;
  r.registry.register('RobotIK', rootPath, instance);
  r.registry.register('Drive', r.registry.getPathForNode(linkNode)!, drive);
  manager.enableHoverType('Drive', true); manager.addBackend(new PickBackend(bake));
  if (placement) manager.addAncestorOverride(node => node === linkNode ? placementNode : null);
  r.scene.updateMatrixWorld(true);
  disposers.push(() => { instance.dispose(); if (placement) instancer.release(placementNode);
    placed.template.removeFromParent(); placementNode.removeFromParent();
    bake.release(placed.instance); placed.baked.dispose(); uber.dispose(); });
  return { pointer, rootPath, linkNode, placementNode, centre, cameraWorld, bake, uber };
}

it.each(['normal', 'planner main model', 'planner placement'] as const)('%s: a press beside markers selects the RobotIK root through the pipeline', async mode => {
  const r = rig(), { manager } = installMarkerPicking(r);
  const surface = await robotSurface(r, manager, mode === 'planner placement');
  if (mode !== 'normal') installPlannerPickFilter(manager, node => node === surface.placementNode);
  const allow = manager.getAllowFilter();
  if (mode === 'planner main model') expect(manager.raycastForRVNodeDetailed(surface.pointer)).toBeNull();
  if (mode === 'planner placement') expect(manager.raycastForRVNodeDetailed(surface.pointer)?.path)
    .toBe(r.registry.getPathForNode(surface.placementNode));
  const hit = pickRobotForPath(manager, surface.pointer);
  expect(hit?.contentNode).toBe(surface.linkNode);
  expect(r.registry.findInParent<RVRobotIK>(surface.linkNode, 'RobotIK')?.node)
    .toBe(r.registry.getNode(surface.rootPath));
  const picks = vi.spyOn(manager, 'raycastForRVNodeDetailed');
  // Real-input smokes (2/3 and 3/3): ordinary mesh and planner-mode mesh.
  if (mode === 'normal' || mode === 'planner main model') await realClickPixel(r, surface.pointer);
  else await clickPixel(r, surface.pointer);
  const press = picks.mock.calls.find(([e]) => e instanceof PointerEvent)?.[0];
  expect(press).toBeDefined();
  expect(press!.clientX).toBeCloseTo(surface.pointer.clientX, 0);
  expect(press!.clientY).toBeCloseTo(surface.pointer.clientY, 0);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(surface.rootPath);
  expect(ikEditStore.getSnapshot()).toBeNull();
  expect(manager.getAllowFilter()).toBe(allow);
}, REAL_INPUT_TIMEOUT);

it.each(['Docs before planner', 'AAS composed after planner'] as const)(
  '%s: a robot press skips only the planner predicate, retaining the mode allow filter', async mode => {
  const r = rig(), { manager } = installMarkerPicking(r);
  const surface = await robotSurface(r, manager);
  let linked = false;
  const modeFilter = vi.fn(() => linked);
  if (mode === 'Docs before planner') manager.setAllowFilter(modeFilter);
  installPlannerPickFilter(manager, () => false);
  if (mode === 'AAS composed after planner') {
    const prior = manager.getAllowFilter()!;
    manager.setAllowFilter(node => prior(node) && modeFilter());
  }
  const allow = manager.getAllowFilter();
  await clickPixel(r, surface.pointer);
  expect(modeFilter).toHaveBeenCalled();
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBeNull();
  expect(ikEditStore.getSnapshot()).toBeNull();
  linked = true;
  // Ordinary click consumers still cannot skip the planner filter.
  expect(manager.raycastForRVNodeDetailed(surface.pointer)).toBeNull();
  await clickPixel(r, surface.pointer);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(surface.rootPath);
  expect(manager.getAllowFilter()).toBe(allow);
  expect(manager.raycastForRVNodeDetailed(surface.pointer)).toBeNull();
}, REAL_INPUT_TIMEOUT);

it('ordinary planner picks replace the prior Docs filter; only the scoped robot press restores it', async () => {
  const r = rig(), { manager } = installMarkerPicking(r), surface = await robotSurface(r, manager, true);
  const docs = vi.fn(() => false), planner = vi.fn((node: Object3D) => node === surface.placementNode);
  manager.setAllowFilter(docs); installPlannerPickFilter(manager, planner);
  const allow = manager.getAllowFilter();
  expect(manager.raycastForRVNodeDetailed(surface.pointer)?.path).toBe(r.registry.getPathForNode(surface.placementNode));
  expect(planner).toHaveBeenCalled(); expect(docs).not.toHaveBeenCalled();
  planner.mockClear();
  expect(pickRobotForPath(manager, surface.pointer)).toBeNull();
  expect(docs).toHaveBeenCalled(); expect(planner).not.toHaveBeenCalled();
  await clickPixel(r, surface.pointer);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).not.toBe(surface.rootPath);
  expect(manager.getAllowFilter()).toBe(allow);
  // The scoped flag has been restored: the ordinary placement pick still works.
  docs.mockClear();
  expect(manager.raycastForRVNodeDetailed(surface.pointer)?.path).toBe(r.registry.getPathForNode(surface.placementNode));
  expect(docs).not.toHaveBeenCalled();
}, REAL_INPUT_TIMEOUT);

it.each(['AAS', 'Docs'] as const)('%s outside planner mode still filters the robot geometry press', async mode => {
  const r = rig(), { manager } = installMarkerPicking(r), surface = await robotSurface(r, manager);
  let linked = false;
  const allow = vi.fn(() => linked); manager.setAllowFilter(allow);
  await clickPixel(r, surface.pointer);
  expect(allow, mode).toHaveBeenCalled();
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBeNull();
  linked = true;
  await clickPixel(r, surface.pointer);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(surface.rootPath);
  expect(manager.getAllowFilter()).toBe(allow);
}, REAL_INPUT_TIMEOUT);

it('planner direct placement dragging retains the explicit RobotIK link-selection exception', async () => {
  const r = rig(), { manager } = installMarkerPicking(r), surface = await robotSurface(r, manager, true);
  surface.placementNode.userData._layoutId = 'surface-placement';
  installPlannerPickFilter(manager, node => node === surface.placementNode);
  const interaction = new CanvasInteractionManager({
    viewer: r.viewer, canvas: r.viewer.renderer.domElement, floorPlane: new Object3D(), store: {},
    isActive: () => true, getPlacementEntry: () => null, getDragEntry: () => null, cancelDraft() {},
    objectMap: new Map([['surface-placement', surface.placementNode]]), bboxSnap: { isArmed: false },
  } as unknown as ConstructorParameters<typeof CanvasInteractionManager>[0]);
  interaction.wire(); disposers.push(() => interaction.dispose());
  await clickPixel(r, surface.pointer);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(surface.rootPath);
  expect(r.viewer.controls.enabled).toBe(true);
}, REAL_INPUT_TIMEOUT);

it.each(['marker', 'placement click', 'placement drag'] as const)(
  '%s: planner geometry below a marker does not reserve the marker press', async mode => {
  const r = rig(), { manager } = installMarkerPicking(r), surface = await robotSurface(r, manager, true);
  // Reuse the baked surface as an ordinary placement, without a RobotIK owner.
  r.registry.unregisterComponent('RobotIK', surface.rootPath);
  surface.placementNode.userData._layoutId = 'surface-placement';
  installPlannerPickFilter(manager, node => node === surface.placementNode);
  const beginExternalDrag = vi.fn(), canvas = r.viewer.renderer.domElement;
  const interaction = new CanvasInteractionManager({
    viewer: r.viewer, canvas, floorPlane: new Object3D(), store: {},
    isActive: () => true, getPlacementEntry: () => null, getDragEntry: () => null, cancelDraft() {},
    objectMap: new Map([['surface-placement', surface.placementNode]]), bboxSnap: { isArmed: false },
    transformControls: { isDragging: false, beginExternalDrag }, boxSelect: { start: vi.fn() },
  } as unknown as ConstructorParameters<typeof CanvasInteractionManager>[0]);
  interaction.wire(); disposers.push(() => interaction.dispose());
  const state = interaction as unknown as { _dragCandidate: { started: boolean } | null };
  expect(manager.raycastForRVNodeDetailed(surface.pointer)?.path).toBe(r.registry.getPathForNode(surface.placementNode));
  if (mode === 'marker') {
    r.a.target.node.position.copy(surface.centre); r.scene.updateMatrixWorld(true);
    expect(robotTools.current!.pointMarkers.pick(surface.pointer)).toBe(r.a.target.node);
    await clickPixel(r, surface.pointer);
    expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
    expect(state._dragCandidate).toBeNull();
    expect(beginExternalDrag).not.toHaveBeenCalled();
    expect(r.viewer.controls.enabled).toBe(true);
  } else if (mode === 'placement click') {
    await clickPixel(r, surface.pointer);
    expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.registry.getPathForNode(surface.placementNode));
    expect(state._dragCandidate).toBeNull();
  } else {
    const pointer = { ...surface.pointer, button: 0, pointerType: 'mouse', pointerId: 83, bubbles: true };
    canvas.dispatchEvent(new PointerEvent('pointerdown', pointer));
    expect(state._dragCandidate?.started).toBe(false);
    expect(r.viewer.controls.enabled).toBe(false);
    canvas.dispatchEvent(new PointerEvent('pointermove', { ...pointer, clientX: pointer.clientX + 15, buttons: 1 }));
    expect(state._dragCandidate?.started).toBe(true);
    expect(beginExternalDrag).toHaveBeenCalledTimes(1);
    expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.registry.getPathForNode(surface.placementNode));
    canvas.dispatchEvent(new PointerEvent('pointerup', pointer));
    expect(state._dragCandidate).toBeNull();
    expect(r.viewer.controls.enabled).toBe(true);
  }
}, REAL_INPUT_TIMEOUT);

it.each(['robot', 'point', 'conveyor'] as const)(
  '%s selected: all robots stay visible and another robot point remains pressable without rebuilding visuals', async selection => {
  const r = rig(), { visualizer } = installMarkerPicking(r);
  const b = r.robots[1], before = drawnPath(r);
  const reachability = vi.spyOn(visualizer as unknown as { updateReachability(v: unknown): void }, 'updateReachability');
  const conveyor = new Object3D(); conveyor.name = 'Conveyor'; r.scene.add(conveyor);
  const conveyorPath = NodeRegistry.computeNodePath(conveyor); r.registry.registerNode(conveyorPath, conveyor);
  r.select(selection === 'robot' ? r.registry.getPathForNode(r.a.robot.node)! : selection === 'point' ? r.point : conveyorPath);
  expect(drawnPath(r)).toEqual(before);
  expect(before.lines.every(line => line.visible)).toBe(true);
  const bHandle = before.markers.find(([, point]) => point.node === b.target.node)![0];
  expect(bHandle.root.visible).toBe(true);
  expect(getOverlaySnapshot().present.map(c => c.id)).toContain('robot-paths');
  expect(reachability).not.toHaveBeenCalled();
  // Even selecting every robot keeps the panel's Robot paths producer alive.
  r.select(r.registry.getPathForNode(r.a.robot.node)!, r.registry.getPathForNode(b.robot.node)!);
  expect(getOverlaySnapshot().present.map(c => c.id)).toContain('robot-paths');
  r.select(selection === 'point' ? r.point : selection === 'robot' ? r.registry.getPathForNode(r.a.robot.node)! : conveyorPath);
  await clickMarker(r, b.target.node);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.registry.getPathForNode(b.target.node));
  expect(b.drives.map(d => d.currentPosition)).toEqual(stored);
}, REAL_INPUT_TIMEOUT);

// Round 8: expected red on e3798f9f5; unrelated field edits cleared every visual.
it.each(['TransportSurface', 'Drive', 'IKTarget', 'IKTarget_2', 'IKPath', 'IKPath_2', 'RobotIK', 'RobotIK_2'])(
  '%s field edits refresh only the affected path and preserve other robots', async componentType => {
  const r = rig(), { visualizer } = installMarkerPicking(r);
  const probe = visualizer as unknown as { updateReachability(v: { robot: RVRobotIK }): void };
  const reach = vi.spyOn(probe, 'updateReachability');
  const before = drawnPath(r), selection = r.viewer.selectionManager.getSnapshot();
  r.solve.mockClear();
  const b = r.robots[1];
  const type = componentType.replace(/_\d+$/, '');
  const node = type === 'IKPath' ? r.a.path.node : type === 'RobotIK' ? r.a.robot.node : r.a.target.node;
  // An unrelated component may even live on the same node as an IK component.
  r.emit('component-field-changed', { nodePath: r.registry.getPathForNode(node)!, componentType,
    fieldName: 'Name' });
  await Promise.resolve();
  const after = drawnPath(r);
  const marker = (paths: ReturnType<typeof drawnPath>, target: Object3D) => paths.markers.find(([, point]) => point.node === target)![0];
  expect(marker(after, b.target.node)).toBe(marker(before, b.target.node));
  expect(r.viewer.selectionManager.getSnapshot()).toBe(selection);
  if (['IKTarget', 'IKPath', 'RobotIK'].includes(type)) {
    expect(marker(after, r.a.target.node)).not.toBe(marker(before, r.a.target.node));
    expect(reach).toHaveBeenCalledTimes(1);
    expect(reach.mock.calls[0][0].robot).toBe(r.a.robot);
    expect(drawnRobotPoints.has(marker(before, r.a.target.node))).toBe(false);
  } else {
    expect(after).toEqual(before);
    expect(reach).not.toHaveBeenCalled();
    expect(r.solve).not.toHaveBeenCalled();
  }
});

function markerFor(r: ReturnType<typeof rig>, target: Object3D) {
  return drawnPath(r).markers.find(([, point]) => point.node === target)![0];
}
function markerColor(r: ReturnType<typeof rig>, target: Object3D): number {
  const root = markerFor(r, target).root;
  expect(root).toBeInstanceOf(Mesh);
  return ((root as Mesh).material as MeshBasicMaterial).color.getHex();
}

// Round 8b: expected red on 4ebb73412; Drive edits never reached the visualizer.
it.each(['Drive', 'Drive_2'].flatMap(componentType =>
  (['UpperLimit', 'LowerLimit'] as const).map(fieldName => ({ componentType, fieldName }))))(
  '$componentType $fieldName recolors only the owning serial robot without moving its target or drives', async ({ componentType, fieldName }) => {
  const r = rig(), b = r.robots[1], drive = r.a.drives[0];
  const chain: SerialChainParams = { ...r.a.robot.getJointChain()!, axisCount: 6,
    axisKind: new Uint8Array(6), linearChainUnitsPerMm: new Float64Array(6).fill(.001) };
  vi.spyOn(r.a.robot, 'getJointChain').mockReturnValue(chain);
  const pose = chainFk(chain, stored).tcp;
  r.a.target.node.position.set(...pose.pos); r.a.target.node.quaternion.set(...pose.quat);
  drive.UseLimits = true; drive.LowerLimit = -180; drive.UpperLimit = 180;
  const solve = vi.fn(() => [{ angles: [...stored], reachable: true }]);
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false,
    solvePieper: () => [], solveCobot: r.solve, solveChain: solve });
  const { visualizer } = installMarkerPicking(r);
  expect(markerColor(r, r.a.target.node)).toBe(0xce93d8);
  const beforeB = markerFor(r, b.target.node), lines = drawnPath(r).lines;
  const world = r.a.target.node.matrixWorld.clone(), state = driveState([...r.a.drives, ...b.drives]);
  const selection = r.viewer.selectionManager.getSnapshot();
  solve.mockClear(); r.solve.mockClear();
  drive[fieldName] = fieldName === 'UpperLimit' ? 20 : 22; // Refuses the provider's 21-degree joint solution.
  const emit = () => r.emit('component-field-changed', {
    nodePath: r.registry.getPathForNode(drive.node)!, componentType, fieldName,
  });
  emit(); await Promise.resolve();
  expect(markerColor(r, r.a.target.node)).toBe(0xff4d4d);
  expect(solve).toHaveBeenCalledTimes(1); expect(r.solve).not.toHaveBeenCalled();
  expect(markerFor(r, b.target.node)).toBe(beforeB);
  expect(drawnPath(r).lines.filter(line => lines.includes(line))).toHaveLength(1);
  expect(r.a.target.node.matrixWorld.equals(world)).toBe(true);
  expect(driveState([...r.a.drives, ...b.drives])).toEqual(state);
  expect(r.viewer.selectionManager.getSnapshot()).toBe(selection);
  drive[fieldName] = fieldName === 'UpperLimit' ? 180 : -180;
  emit(); await Promise.resolve();
  expect(markerColor(r, r.a.target.node)).toBe(0xce93d8);
  // An event queued just before teardown must not resurrect any markers.
  emit(); visualizer.onDeactivate(); await Promise.resolve();
  expect(drawnPath(r).markers).toHaveLength(0);
  expect(solve).toHaveBeenCalledTimes(2);
});

it.each(['Drive', 'Drive_2'].flatMap(componentType => ['conveyor', 'IKTarget node', 'unresolved node'].map(location => ({ componentType, location }))))(
  '$componentType limit edits on an unrelated drive ($location) preserve every robot visual and reach cache', async ({ componentType, location }) => {
  const r = rig(), node = location === 'IKTarget node' ? r.a.target.node : new Object3D();
  if (location !== 'IKTarget node') { node.name = 'Conveyor'; r.scene.add(node); }
  const drive = new RVDrive(node); drive.initDrive();
  const nodePath = NodeRegistry.computeNodePath(node);
  r.registry.registerNode(nodePath, node); r.registry.register('Drive', nodePath, drive);
  const { visualizer, gizmos } = installMarkerPicking(r), before = drawnPath(r);
  const reach = vi.spyOn(visualizer as unknown as { updateReachability(v: unknown): void }, 'updateReachability');
  const create = vi.spyOn(gizmos, 'create').mockClear(); r.solve.mockClear();
  drive.UpperLimit = 10;
  r.emit('component-field-changed', { nodePath: location === 'unresolved node' ? 'Missing/Drive' : nodePath, componentType, fieldName: 'UpperLimit' });
  await Promise.resolve();
  expect(drawnPath(r)).toEqual(before);
  expect(create).not.toHaveBeenCalled(); expect(reach).not.toHaveBeenCalled(); expect(r.solve).not.toHaveBeenCalled();
});

it.each(['Drive', 'Drive_2'].flatMap(componentType => [false, true].map(shared => ({ componentType, shared }))))(
  '$componentType rail limit edits refresh every linked robot (shared: $shared)', async ({ componentType, shared }) => {
  const r = rig(), railNode = new Object3D(); railNode.name = 'Rail'; r.scene.add(railNode);
  const rail = new RVDrive(railNode); rail.Direction = DriveDirection.LinearX;
  rail.UseLimits = true; rail.LowerLimit = 0; rail.UpperLimit = 1000; rail.initDrive();
  const nodePath = NodeRegistry.computeNodePath(railNode);
  r.registry.registerNode(nodePath, railNode); r.registry.register('Drive', nodePath, rail);
  r.a.target.ExternalAxisPos = 500;
  r.robots[1].target.ExternalAxisPos = 500;
  const previous = externalAxisHooks(); disposers.push(() => setExternalAxisHooks(previous));
  // Exercise the lazy reach seam, reading the same fixed rail value and limits as its solver.
  const linked = (robot: RVRobotIK) => robot === r.a.robot || shared;
  const reach = vi.fn((robot: RVRobotIK, target: RVIKTarget) => !linked(robot) ? null :
    target.ExternalAxisPos <= rail.UpperLimit ? 'reachable' as const : 'unreachable' as const);
  setExternalAxisHooks({ linkOf: robot => linked(robot) ? { robot, drive: rail, unusable: null } : null,
    solve: () => null, createPathDriver: () => { throw new Error('Display must not start a path'); },
    authoringSolve: () => { throw new Error('The reach seam owns this display solve'); }, reach });
  installMarkerPicking(r);
  expect(markerColor(r, r.a.target.node)).toBe(0xce93d8);
  const b = r.robots[1], beforeB = markerFor(r, b.target.node), state = driveState([...r.a.drives, rail]);
  expect(r.a.robot.getAxisDrives()).not.toContain(rail);
  reach.mockClear(); r.solve.mockClear();
  rail.UpperLimit = 400;
  r.emit('component-field-changed', { nodePath, componentType, fieldName: 'UpperLimit' });
  await Promise.resolve();
  expect(markerColor(r, r.a.target.node)).toBe(0xff4d4d);
  expect(reach).toHaveBeenCalledTimes(shared ? 2 : 1); expect(reach).toHaveBeenCalledWith(r.a.robot, r.a.target);
  if (shared) {
    expect(markerFor(r, b.target.node)).not.toBe(beforeB);
    expect(markerColor(r, b.target.node)).toBe(0xff4d4d);
  } else expect(markerFor(r, b.target.node)).toBe(beforeB);
  expect(r.solve).not.toHaveBeenCalled();
  expect(driveState([...r.a.drives, rail])).toEqual(state);
});

// Preservation guard for the allocation-free segment buffer simplification.
it('retains world-space segment endpoints and colors across a scoped interpolation refresh', async () => {
  const r = rig(), b = r.robots[1];
  r.a.path.node.userData.realvirtual.IKPath.Path = [r.a.target, b.target].map(target => ({
    type: 'ComponentReference', componentType: 'IKTarget', address: r.registry.getAddressForNode(target.node)!,
  }));
  r.a.path.reapplyConfig('Path');
  b.target.InterpolationToTarget = 'Linear';
  installMarkerPicking(r);
  const check = (rgb: number[]) => {
    const line = drawnPath(r).lines.find((line): line is LineSegments =>
      line instanceof LineSegments && line.geometry.getAttribute('position').count === 2)!;
    expect(Array.from(line.geometry.getAttribute('position').array)).toEqual(Array.from(new Float32Array(
      [r.a.target.node, b.target.node].flatMap(node => node.matrixWorld.elements.slice(12, 15)))));
    expect(Array.from(line.geometry.getAttribute('color').array)).toEqual(Array.from(new Float32Array([...rgb, ...rgb])));
  };
  check([.161, .714, .965]);
  b.target.InterpolationToTarget = 'PointToPoint';
  r.emit('component-field-changed', { nodePath: r.registry.getPathForNode(b.target.node)!, componentType: 'IKTarget',
    fieldName: 'InterpolationToTarget' });
  await Promise.resolve();
  check([.729, .408, .784]);
});

// Round 8: expected red on e3798f9f5; a cancelled candidate reserved the next press.
it.each(['pointercancel', 'blur'] as const)('%s releases the planner touch candidate and restores marker input', async event => {
  const r = rig(), { manager } = installMarkerPicking(r), surface = await robotSurface(r, manager, true);
  r.registry.unregisterComponent('RobotIK', surface.rootPath);
  surface.placementNode.userData._layoutId = 'surface-placement';
  const canvas = r.viewer.renderer.domElement, beginExternalDrag = vi.fn();
  const interaction = new CanvasInteractionManager({
    viewer: r.viewer, canvas, floorPlane: new Object3D(), store: {},
    isActive: () => true, getPlacementEntry: () => null, getDragEntry: () => null, cancelDraft() {},
    objectMap: new Map([['surface-placement', surface.placementNode]]), bboxSnap: { isArmed: false },
    transformControls: { isDragging: false, beginExternalDrag }, boxSelect: { start: vi.fn() },
  } as unknown as ConstructorParameters<typeof CanvasInteractionManager>[0]);
  interaction.wire(); disposers.push(() => interaction.dispose());
  const pointer = { ...surface.pointer, button: 0, pointerType: 'touch', pointerId: 86, bubbles: true };
  canvas.dispatchEvent(new PointerEvent('pointerdown', pointer));
  expect(r.viewer.controls.enabled).toBe(false);
  const owns = () => [...canvasPointerTools.get(canvas)!].some(fn => fn(new PointerEvent('pointermove', pointer)));
  expect(owns()).toBe(true);
  if (event === 'blur') window.dispatchEvent(new Event('blur'));
  else canvas.dispatchEvent(new PointerEvent('pointercancel', pointer));
  expect(r.viewer.controls.enabled).toBe(true);
  expect(owns()).toBe(false);
  canvas.dispatchEvent(new PointerEvent('pointermove', { ...pointer, clientX: pointer.clientX + 15 }));
  expect(beginExternalDrag).not.toHaveBeenCalled();
  const press = { ...markerPointer(r), button: 0, pointerType: 'touch', pointerId: 87, bubbles: true };
  canvas.dispatchEvent(new PointerEvent('pointerdown', press));
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  canvas.dispatchEvent(new PointerEvent('pointerup', press));
  interaction.dispose();
  r.viewer.controls.enabled = false;
  window.dispatchEvent(new Event(event));
  expect(r.viewer.controls.enabled).toBe(false);
});

it('another robot busy point can be selected while A is selected, preserving B motion and showing its ghost', async () => {
  const r = rig(); installMarkerPicking(r);
  const b = r.robots[1]; b.target.WaitForSeconds = 100;
  b.path.startPath(); b.path.fixedUpdate(.01); b.drives.forEach(d => d.update(.01)); r.tick(.01); r.frame();
  r.select(r.registry.getPathForNode(r.a.robot.node)!);
  const before = driveState(b.drives);
  await clickMarker(r, b.target.node);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.registry.getPathForNode(b.target.node));
  expect(overlay(r).visible).toBe(true);
  expect(ikEditStore.getSnapshot()?.busyKind).toBe('path');
  expect(driveState(b.drives)).toEqual(before);
  expect(b.path.PathIsActive).toBe(true);
}, REAL_INPUT_TIMEOUT);

it.each(['placements-materialized', 'socket-swap-completed', 'editor-structure-changed', 'external-axis links', 'RobotIK', 'RobotIK_2'] as const)(
  '%s: a rebound path rebuilds its markers for the effective robot without another selection', async event => {
  const r = rig(), b = r.robots[1];
  // Give the real path the host's content bus, as the production loader does.
  r.a.path.init({ scene: r.scene, root: r.scene, registry: r.registry, signalStore: r.signalStore,
    expectSceneReady: true, events: { on: r.viewer.on.bind(r.viewer) },
  } as unknown as Parameters<typeof r.a.path.init>[0]);
  const { visualizer } = installMarkerPicking(r);
  r.select(r.registry.getPathForNode(b.robot.node)!);
  const before = drawnPath(r).markers.find(([, point]) => point.node === r.a.target.node)!;
  expect(before[1].robot).toBe(r.a.robot.node);
  const selection = r.viewer.selectionManager.getSnapshot();
  r.a.path.node.userData.realvirtual.IKPath.RobotIK = {
    type: 'ComponentReference', componentType: 'RobotIK', address: r.registry.getAddressForNode(b.robot.node)!,
  };
  const refresh = () => {
    if (event === 'external-axis links') notifyExternalAxisLinksChanged();
    else if (event.startsWith('RobotIK')) r.emit('component-field-changed', {
      nodePath: r.registry.getPathForNode(b.robot.node)!, componentType: event, fieldName: 'Name',
    });
    else r.emit(event);
  };
  refresh();
  await Promise.resolve();
  expect(r.a.path.robot).toBe(b.robot);
  expect(r.viewer.selectionManager.getSnapshot()).toBe(selection);
  const after = drawnPath(r).markers.find(([, point]) => point.node === r.a.target.node)!;
  expect(after[0]).not.toBe(before[0]);
  expect(after[1].robot).toBe(b.robot.node);
  setOverlayVisible('robot-paths', false);
  expect(after[0].root.visible).toBe(false); // The shared category also hides selected B.
  expect(drawnRobotPoints.has(before[0])).toBe(false);
  const selectionRefresh = vi.spyOn(visualizer as unknown as { refreshSelection(): void }, 'refreshSelection');
  visualizer.onDeactivate();
  refresh();
  await Promise.resolve();
  expect(selectionRefresh).not.toHaveBeenCalled();
});

it.each(['measurement', 'annotation'] as const)('%s owns a press near a marker and releases its canvas ownership on teardown', async mode => {
  const r = rig(); installMarkerPicking(r);
  Object.assign(r.viewer, { markRenderDirty() {}, contextMenu: { register() {} } });
  const tool = mode === 'measurement' ? new MeasurementPlugin() : new AnnotationPlugin();
  const down = vi.spyOn(tool as unknown as { _handlePointerDown(e: PointerEvent): void }, '_handlePointerDown');
  tool.onModelLoaded({ drives: [] } as never, r.viewer);
  disposers.push(() => tool.dispose());
  if (tool instanceof MeasurementPlugin) tool.measurementMode = true; else tool.annotationMode = true;
  await clickMarker(r);
  expect(down).toHaveBeenCalled();
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBeNull();
  expect(ikEditStore.getSnapshot()).toBeNull();
  if (tool instanceof MeasurementPlugin) tool.measurementMode = false; else tool.annotationMode = false;
  tool.onModelCleared();
  expect(canvasPointerTools.get(r.viewer.renderer.domElement)?.size ?? 0).toBe(0);
  await clickMarker(r);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
}, REAL_INPUT_TIMEOUT);

it('a Jog gizmo created after the markers gets the overlapping centre press and releases ownership', () => {
  const r = rig(); installMarkerPicking(r);
  const canvas = r.viewer.renderer.domElement, owners = canvasPointerTools.get(canvas)?.size ?? 0;
  const jog = new RobotJog(r.a.robot, {
    scene: r.scene, camera: r.viewer.camera, renderer: { domElement: canvas }, controls: r.viewer.controls,
    present: () => true, changed() {}, markRenderDirty() {}, markShadowsDirty() {},
  }, r.registry.getPathForNode(r.a.robot.node)!, 'world');
  disposers.push(() => jog.release()); jog.attach();
  r.viewer.camera.position.copy(jog.target.position).add(new Vector3(3, 3, 3));
  r.viewer.camera.lookAt(jog.target.position); r.viewer.camera.updateMatrixWorld(true);
  r.a.target.node.position.copy(jog.target.position); r.scene.updateMatrixWorld(true); jog.gizmo.update();
  const pointer = { ...markerPointer(r), button: 0, pointerType: 'mouse', pointerId: 84, bubbles: true, cancelable: true };
  expect(robotTools.current!.pointMarkers.pick(pointer)).toBe(r.a.target.node);
  expect(jog.gizmo.handleAt(new PointerEvent('pointerdown', pointer))).toBe('center');
  canvas.dispatchEvent(new PointerEvent('pointerdown', pointer));
  expect(jog.gizmo.isDragging).toBe(true);
  expect(r.viewer.controls.enabled).toBe(false);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBeNull();
  const active = [...canvasPointerTools.get(canvas)!];
  expect(active.some(owns => owns(new PointerEvent('pointermove', pointer)))).toBe(true);
  canvas.dispatchEvent(new PointerEvent('pointerup', pointer));
  expect(jog.gizmo.isDragging).toBe(false);
  jog.release();
  expect(canvasPointerTools.get(canvas)?.size ?? 0).toBe(owners);
});

it.each(['active', 'blocked', 'driver removed', 'deactivated'] as const)(
  '%s: the drive-axis arrow owns an overlapping marker only while its drag driver can press', mode => {
  const r = rig(); installMarkerPicking(r);
  const canvas = r.viewer.renderer.domElement, owners = canvasPointerTools.get(canvas)?.size ?? 0;
  const previous = getDriveDragDriver();
  disposers.push(() => setDriveDragDriver(previous));
  const driver = { preview: vi.fn(), release: vi.fn(), cancel: vi.fn(), isBlocked: () => mode === 'blocked' };
  setDriveDragDriver(driver);
  Object.assign(r.viewer, { showDriveAxisGizmo: true, markRenderDirty() {} });
  const node = new Object3D(); node.name = 'TableSlide'; node.position.copy(r.a.target.node.position); r.scene.add(node);
  const path = NodeRegistry.computeNodePath(node); r.registry.registerNode(path, node);
  const drive = new RVDrive(node); drive.Direction = DriveDirection.LinearX; drive.initDrive(); r.registry.register('Drive', path, drive);
  const plugin = new DriveAxisGizmoPlugin(); plugin.init(r.viewer); disposers.push(() => plugin.dispose());
  r.select(path); r.scene.updateMatrixWorld(true); plugin.onRender();
  const arrow = r.scene.getObjectByName('__rvDriveAxisGizmo')!;
  expect(arrow).toBeDefined();
  r.a.target.node.position.copy(arrow.getWorldPosition(new Vector3())); r.scene.updateMatrixWorld(true);
  const pointer = { ...markerPointer(r), button: 0, pointerType: 'mouse', pointerId: 85, bubbles: true, cancelable: true };
  expect(robotTools.current!.pointMarkers.pick(pointer)).toBe(r.a.target.node);
  const pick = plugin as unknown as { _pickHandle(e: PointerEvent): { kind: string } | null };
  expect(pick._pickHandle(new PointerEvent('pointerdown', pointer))?.kind).toBe('linear');
  if (mode === 'driver removed') setDriveDragDriver(null);
  if (mode === 'deactivated') plugin.onDeactivate();
  canvas.dispatchEvent(new PointerEvent('pointerdown', pointer));
  expect(plugin.isEngaged).toBe(mode === 'active');
  if (mode === 'active') {
    expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(path);
    expect(r.viewer.controls.enabled).toBe(false);
    const active = [...canvasPointerTools.get(canvas)!];
    expect(active.some(owns => owns(new PointerEvent('pointermove', pointer)))).toBe(true);
  } else expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  canvas.dispatchEvent(new PointerEvent('pointerup', pointer));
  if (mode === 'active') expect(driver.release).toHaveBeenCalledTimes(1);
  plugin.onDeactivate();
  expect(canvasPointerTools.get(canvas)?.size ?? 0).toBe(owners);
  plugin.onActivate(r.viewer);
  expect(canvasPointerTools.get(canvas)?.size ?? 0).toBe(owners + (getDriveDragDriver() ? 1 : 0));
  plugin.dispose();
  expect(canvasPointerTools.get(canvas)?.size ?? 0).toBe(owners);
});

it('planner placement retains down/up near a marker and commits its draft', async () => {
  const r = rig(); installMarkerPicking(r);
  const floor = new Mesh(new BoxGeometry(100, .01, 100), new MeshBasicMaterial());
  floor.position.y = -.2; floor.updateMatrixWorld(true);
  const commitDraft = vi.fn(async () => {});
  const interaction = new CanvasInteractionManager({
    viewer: r.viewer, canvas: r.viewer.renderer.domElement, store: {}, floorPlane: floor,
    isActive: () => true, getPlacementEntry: () => ({ id: 'placing' }), getDragEntry: () => null,
    startDraft() {}, moveDraft() {}, cancelDraft() {}, commitDraft, objectMap: new Map(), bboxSnap: { isArmed: false },
  } as unknown as ConstructorParameters<typeof CanvasInteractionManager>[0]);
  interaction.wire();
  disposers.push(() => { interaction.dispose(); floor.geometry.dispose(); floor.material.dispose(); });
  await clickMarker(r);
  expect(commitDraft).toHaveBeenCalledTimes(1);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBeNull();
  expect(ikEditStore.getSnapshot()).toBeNull();
}, REAL_INPUT_TIMEOUT);

it('pointerup without click releases the claim before the next RaycastManager hover move', async () => {
  const r = rig(), { manager } = installMarkerPicking(r);
  const canvas = r.viewer.renderer.domElement, pointer = markerPointer(r);
  const down = new PointerEvent('pointerdown', { ...pointer, pointerId: 71, button: 0, bubbles: true, cancelable: true });
  canvas.dispatchEvent(down);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  window.dispatchEvent(new PointerEvent('pointerup', { ...pointer, pointerId: 71, button: 0, bubbles: true, cancelable: true }));
  const click = vi.fn(); canvas.addEventListener('click', click);
  canvas.dispatchEvent(new PointerEvent('click', { ...pointer, pointerId: 71, button: 0, bubbles: true, cancelable: true }));
  expect(click).not.toHaveBeenCalled(); canvas.removeEventListener('click', click);
  // Start a second gesture whose release has no click at all.
  r.select(); canvas.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, pointerId: 72, button: 0, bubbles: true, cancelable: true }));
  window.dispatchEvent(new PointerEvent('pointerup', { ...pointer, pointerId: 72, button: 0 }));
  await new Promise(resolve => setTimeout(resolve, 10));
  const hover = vi.spyOn(manager as unknown as { _sampleHover(x: number, y: number): void }, '_sampleHover');
  canvas.dispatchEvent(new PointerEvent('pointermove', { ...pointer, clientX: pointer.clientX + 2, pointerId: 72, bubbles: true }));
  expect(manager.pointerClientX).toBeCloseTo(pointer.clientX + 2);
  expect(hover).toHaveBeenCalled();
});

it('an opaque non-robot surface beside markers blocks the robot behind it in the pipeline', async () => {
  const r = rig(), { manager } = installMarkerPicking(r);
  const surface = await robotSurface(r, manager);
  expect(manager.raycastForRVNodeDetailed(surface.pointer)?.contentNode).toBe(surface.linkNode);
  // A main-model root has no pick owner: this opaque chunk must end the ray.
  const blocker = group('OpaqueHousing');
  blocker.position.copy(surface.centre).lerp(surface.cameraWorld, .5); blocker.scale.setScalar(.15);
  blocker.add(uberMesh(surface.uber, 'housing'));
  const placed = await bakeAndPlace(blocker, surface.bake, { uber: surface.uber }); r.scene.add(placed.template);
  r.scene.updateMatrixWorld(true);
  disposers.push(() => { placed.template.removeFromParent(); surface.bake.release(placed.instance); placed.baked.dispose(); });
  const raw = manager.pickDetailed(surface.pointer);
  expect(surface.bake.instanceOfMesh(raw!.mesh)).toBe(placed.instance);
  expect(manager.raycastForRVNodeDetailed(surface.pointer)).toBeNull();
  await clickPixel(r, surface.pointer);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBeNull();
}, REAL_INPUT_TIMEOUT);

it('a marker drawn on top wins over opaque baked robot geometry at the same pixel', async () => {
  const r = rig(), { manager } = installMarkerPicking(r);
  r.select(r.registry.getPathForNode(r.a.robot.node)!);
  expect(r.probe.candidates.length).toBeGreaterThan(0);
  const targetWorld = new Vector3().setFromMatrixPosition(r.a.target.node.matrixWorld);
  const cameraWorld = r.viewer.camera.getWorldPosition(new Vector3());
  const projected = targetWorld.clone().project(r.viewer.camera);
  const pointer = { clientX: (projected.x + 1) * 100, clientY: (1 - projected.y) * 100 };
  expect(manager.raycastForRVNodeDetailed(pointer)).toBeNull();
  const uber = new RVUberMaterial(false), bake = new BakeRegistry();
  // A main-model bake root is deliberately unowned. Put the selectable robot
  // below an asset root so its segment receives the RobotIK pick owner.
  const asset = group('CoverAsset');
  const cover = withComponent(group('OpaqueRobot'), 'RobotIK');
  cover.position.copy(targetWorld).lerp(cameraWorld, .5); cover.scale.setScalar(.4);
  cover.add(uberMesh(uber, 'coverMesh')); asset.add(cover);
  const placed = await bakeAndPlace(asset, bake, { uber }); r.scene.add(placed.template);
  placed.template.traverse(n => r.registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const coverNode = placed.node('OpaqueRobot'), coverRobot = new RVRobotIK(coverNode);
  const coverPath = r.registry.getPathForNode(coverNode)!;
  r.registry.register('RobotIK', coverPath, coverRobot);
  manager.addBackend(new PickBackend(bake));
  r.scene.updateMatrixWorld(true);
  disposers.push(() => { coverRobot.dispose(); placed.template.removeFromParent(); bake.release(placed.instance); placed.baked.dispose(); uber.dispose(); });
  // Verify the nearest visible triangle at this pixel through the shared backend,
  // then verify its selectable owner before dispatching the actual marker press.
  const surface = manager.pickDetailed(pointer);
  expect(surface).not.toBeNull();
  expect(bake.instanceOfMesh(surface!.mesh)).toBe(placed.instance);
  expect(surface!.point.distanceTo(cameraWorld)).toBeLessThan(targetWorld.distanceTo(cameraWorld));
  const hit = manager.raycastForRVNodeDetailed(pointer);
  expect(hit?.path).toBe(coverPath);
  expect(hit?.contentNode).toBe(coverNode);
  expect(hit?.hitPoint).toEqual(surface!.point.toArray());
  await clickPixel(r, pointer);
  expect(r.viewer.selectionManager.getSnapshot().primaryPath).toBe(r.point);
  expect(ikEditStore.getSnapshot()?.path).toBe(r.point);
}, REAL_INPUT_TIMEOUT);

it('a selected robot path with several points creates no ghosts until a busy point is clicked', async () => {
  const r = rig();
  const next = new RVIKTarget(new Object3D()); next.node.name = 'Next'; r.scene.add(next.node);
  next.AxisPos = [...stored];
  const nextPath = NodeRegistry.computeNodePath(next.node);
  r.registry.registerNode(nextPath, next.node); r.registry.register('IKTarget', nextPath, next);
  r.a.path.insertTarget(r.a.path.targets.length, next);
  const ghosts = () => {
    const found: Object3D[] = [];
    r.scene.traverse(n => { if (n.name === '__rvIKGhost' || n.name === '__rvRobotGhost') found.push(n); });
    return found;
  };
  const robotPath = r.registry.getPathForNode(r.a.robot.node)!;
  r.select(robotPath);
  expect(ghosts()).toHaveLength(0);
  r.emit('component-reloaded', { componentType: 'IKPath' }); await Promise.resolve();
  expect(ghosts()).toHaveLength(0);
  start(r); r.select(robotPath);
  expect(ghosts()).toHaveLength(0);
  installMarkerPicking(r); await clickMarker(r);
  expect(ghosts().map(n => n.name)).toEqual(['__rvRobotGhost']);
  expect(ghosts()[0].visible).toBe(true);
}, REAL_INPUT_TIMEOUT);

it('moves the ghost on selection and point changes, and hides it when selection leaves points', async () => {
  const r = rig(); start(r); r.select(r.point);
  const ghost = overlay(r), first = ghost.getObjectByName('J0')!.matrixWorld.clone();
  const next = new RVIKTarget(new Object3D()); next.node.name = 'Next'; r.scene.add(next.node);
  next.AxisPos = [-20, 10, 30, -40, 25, 5];
  const nextPath = NodeRegistry.computeNodePath(next.node);
  r.registry.registerNode(nextPath, next.node); r.registry.register('IKTarget', nextPath, next);
  r.a.path.insertTarget(r.a.path.targets.length, next);
  r.solve.mockReturnValue([{ angles: next.AxisPos, reachable: true }]);
  r.select(nextPath);
  expect(r.create).toHaveBeenCalledTimes(1); expect(ghost.visible).toBe(true);
  expect(ghost.getObjectByName('J0')!.matrixWorld.equals(first)).toBe(false);
  const second = ghost.getObjectByName('J0')!.matrixWorld.clone();
  r.solve.mockReturnValue([{ angles: [45, 0, 0, 0, 0, 0], reachable: true }]);
  r.emit('component-field-changed', { componentType: 'IKTarget', nodePath: nextPath, field: 'AxisPos' });
  await Promise.resolve();
  expect(ghost.getObjectByName('J0')!.matrixWorld.equals(second)).toBe(false);
  const beforeTransform = ghost.getObjectByName('J0')!.matrixWorld.clone();
  r.solve.mockReturnValue([{ angles: [-45, 0, 0, 0, 0, 0], reachable: true }]);
  next.node.position.x += .1;
  r.emit('layout-transform-update', { path: nextPath, position: next.node.position.toArray(), rotation: [0, 0, 0] });
  await Promise.resolve();
  expect(ghost.getObjectByName('J0')!.matrixWorld.equals(beforeTransform)).toBe(false);
  r.select(r.registry.getPathForNode(r.a.robot.node)!); expect(ghost.visible).toBe(false);
  r.select(nextPath); expect(ghost.visible).toBe(true);
  r.select(); expect(ghost.visible).toBe(false);
});

it('yields a selected free point to a ghost, then hides on Stop without posing until the next selection', () => {
  const r = rig(); r.select(r.point); expect(r.create).not.toHaveBeenCalled();
  start(r); expect(overlay(r).visible).toBe(true);
  stopRobotMotion(r.a.robot);
  const before = driveState(r.a.drives), writes = r.a.drives.map(d => vi.spyOn(d, 'applyToNode'));
  r.frame(); expect(overlay(r).visible).toBe(false);
  // claimAxes deliberately sets positionOverwrite on reclaim. Positions, targets,
  // running flags and node poses must stay unchanged; no applyToNode is allowed.
  expect(driveState(r.a.drives).map(s => [s[0], s[1], ...s.slice(3, -1)]))
    .toEqual(before.map(s => [s[0], s[1], ...s.slice(3, -1)]));
  expect(r.a.drives.every(d => axisOwner(d) !== null && d.positionOverwrite)).toBe(true);
  for (const write of writes) expect(write).not.toHaveBeenCalled();
  r.frame(); for (const write of writes) expect(write).not.toHaveBeenCalled();
  r.select(r.point); expect(r.a.drives.map(d => d.currentPosition)).toEqual(stored);
  expect(overlay(r).visible).toBe(false);
});

it.each(['manual Jog', 'manual Go to', 'live', 'foreign claim', 'MotionGroup', 'chain latch'] as const)(
  '%s: robot state selects a ghost and preserves its authority', mode => {
    const r = rig(), a = r.a;
    if (mode.startsWith('manual')) setRobotManualActive(a.robot, mode);
    else if (mode === 'live') a.drives[0].liveControlled = true;
    else if (mode === 'foreign claim') claimAxes(a.drives, { label: 'fixture', name: 'Foreign controller' });
    else if (mode === 'MotionGroup') {
      const previous = robotTools.group; robotTools.group = { ownerOf: robot => robot === a.robot ? { runtimeKey: 'Group' } : null };
      disposers.push(() => { robotTools.group = previous; });
    } else { a.path.LoopPath = true; start(r); a.path.PathIsActive = false; }
    const before = driveState(a.drives); r.select(r.point);
    expect(overlay(r).visible).toBe(true); expect(driveState(a.drives)).toEqual(before);
    expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
    expect(ikEditStore.getSnapshot()?.busyKind).toBe(mode.startsWith('manual') ? 'jog'
      : mode === 'live' ? 'live' : mode === 'MotionGroup' ? 'group' : mode === 'chain latch' ? 'chain' : 'foreign');
    const Content = popoverContentRegistry.get('ik-target')!; render(<Content />);
    expect(screen.getByRole('status').textContent).toBe('Preview - the robot keeps running');
    expect(screen.getByRole('status').textContent).not.toContain('Stop the path');
    setRobotManualActive(a.robot);
  },
);

it.each(['path', 'jog'] as const)('%s keeps document refusal ahead of the structured busy preview hint', kind => {
  const r = rig();
  if (kind === 'path') start(r); else setRobotManualActive(r.a.robot, 'Jog');
  r.select(r.point);
  expect(ikEditStore.getSnapshot()?.busyKind).toBe(kind);
  const reason = kind === 'path' ? 'Controller programme active' : "IKPath 'display text' is running";
  ikEditStore.updateValues({ blockedReason: reason });
  const Content = popoverContentRegistry.get('ik-target')!; render(<Content />);
  expect(screen.getByRole('status').textContent).toBe(reason);
  setRobotManualActive(r.a.robot);
});

it.each(['reachable', 'unreachable', 'no solver with replay', 'no solver without replay', 'budget occupied'] as const)(
  '%s: distinguishes verified solutions, unavailable solvers and unreachable poses despite saved angles', mode => {
    const r = rig(); start(r);
    if (mode === 'unreachable') r.solve.mockReturnValue([]);
    if (mode.startsWith('no solver')) ikSolverRegistry.register(null);
    if (mode === 'no solver without replay') r.a.target.AxisPos = [];
    if (mode === 'budget occupied') {
      ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false, solvePieper: () => [] });
      ikSolverRegistry.claimLiveSolve('other');
    }
    const claims = ikSolverRegistry.liveSolveClaimKeys(), before = driveState(r.a.drives);
    r.select(r.point); const Content = popoverContentRegistry.get('ik-target')!; render(<Content />);
    const shown = mode === 'reachable' || mode === 'no solver with replay' || mode === 'budget occupied';
    expect(overlay(r)?.visible ?? false).toBe(shown);
    if (shown) {
      const ghost = r.create.mock.results[0].value;
      expect(ghost.state).toBe(mode === 'reachable' ? 'reachable' : 'replay');
      expect(screen.getByRole('status').textContent)
        .toBe('Preview - the robot keeps running');
    } else expect(screen.getByRole('status').textContent).toContain(mode === 'unreachable' ? 'not reachable' : 'solver');
    if (mode === 'no solver with replay' || mode === 'budget occupied') expect(screen.getByText('not verified')).not.toBeNull();
    expect((screen.getByLabelText('Pos (mm) X') as HTMLInputElement).disabled).toBe(false);
    ikEditStore.getController()!.previewSolution(null);
    expect(overlay(r)?.visible ?? false).toBe(shown);
    ikEditStore.getController()!.setPose('x', 650);
    ikEditStore.getController()!.cycleSolution(1);
    expect(driveState(r.a.drives)).toEqual(before); expect(ikSolverRegistry.liveSolveClaimKeys()).toEqual(claims);
  },
);

it.each(['solved', 'replay'] as const)('rail %s: passes the point rail value and leaves the rail drive untouched', mode => {
  const r = rig(), railNode = new Object3D(); r.scene.add(railNode); railNode.add(r.a.robot.node);
  const rail = new RVDrive(railNode); rail.Direction = DriveDirection.LinearX; rail.initDrive();
  rail.currentPosition = 750; rail.applyToNode(); r.scene.updateMatrixWorld(true);
  r.a.target.ExternalAxisPos = 500;
  const previous = externalAxisHooks(); disposers.push(() => setExternalAxisHooks(previous));
  setExternalAxisHooks({ targetEdit, linkOf: robot => robot === r.a.robot ? { robot, drive: rail, unusable: null } : null,
    solve: () => null, createPathDriver: () => { throw new Error('Display must not start a path'); },
    authoringSolve: (_robot, _link, _world, _seed, _external, base) => ({ ...base, solver: 'cobot',
      reachable: true, solutions: [stored], angles: stored, selectedIndex: 0, externalAxisMm: 500, refusal: null, refusalCode: null }),
    reach: () => null });
  setRobotManualActive(r.a.robot, 'Jog');
  if (mode === 'replay') ikSolverRegistry.register(null);
  const before = driveState([...r.a.drives, rail]), write = vi.spyOn(rail, 'applyToNode');
  r.select(r.point); const ghost = r.create.mock.results[0].value, show = vi.spyOn(ghost, 'show');
  r.select(r.point);
  expect(show).toHaveBeenLastCalledWith(r.a.robot, stored, 500, mode === 'solved' ? 'reachable' : 'replay');
  expect(overlay(r).matrixWorld.elements[12]).toBeCloseTo(-.5, 8);
  expect(driveState([...r.a.drives, rail])).toEqual(before); expect(write).not.toHaveBeenCalled();
  setRobotManualActive(r.a.robot);
});

it.each(['model clear', 'dispose'] as const)('%s releases the busy ghost', mode => {
  const r = rig(); start(r); r.select(r.point); const ghost = overlay(r);
  expect(ghost.visible).toBe(true);
  if (mode === 'model clear') r.clear(); else r.plugin.dispose();
  expect(ghost.parent).toBeNull(); expect(ghost.children).toHaveLength(0);
});

it('does not replay a declared but unavailable rail at the live base instead of the stored rail position', () => {
  const r = rig();
  vi.spyOn(r.a.robot, 'externalAxisDeclared').mockReturnValue(true);
  r.a.target.ExternalAxisPos = 500;
  ikSolverRegistry.register(null);
  r.select(r.point);
  expect(overlay(r)?.visible ?? false).toBe(false);
  expect(ikEditStore.getSnapshot()?.previewReason).toContain('preview unavailable');
});
