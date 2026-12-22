// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Browser regressions authored before implementation; do not run on this machine.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, PerspectiveCamera, Scene, Sprite, Vector3 } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry, type ComponentRef } from '../src/core/engine/rv-node-registry';
import { GizmoOverlayManager } from '../src/core/engine/rv-gizmo-manager';
import { MotionTargetMarkers } from '../src/core/engine/rv-motion-target-markers';
import { RobotPointMarkers } from '../src/core/engine/rv-robot-point-markers';
import { drawnRobotPoints, pointMarkerGizmos, robotTools } from '../src/core/engine/rv-robot-tools-port';
import { PATH_POINT_BUBBLE_PX, PATH_REACH_COLOR } from '../src/core/engine/rv-path-colors';
import { HIGHLIGHT_OVERLAY_LAYER } from '../src/core/engine/rv-group-registry';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { getNodeId, setNodeId } from '../src/core/engine/rv-node-id';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { IKPathVisualizerPlugin } from '../src/plugins/ik-path-visualizer-plugin';
import { RobotPointTriads } from '../src/core/engine/rv-robot-point-triads';
import { worldPerPixelAtDepth } from '../src/core/engine/rv-screen-space-scale';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RobotTools } from '../src/core/engine/rv-robot-tools-types';
import { PoseTriad } from '../src/core/engine/rv-pose-triad';
import type { PathVisual } from '../src/core/engine/rv-path-visual';

const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(off => off()); vi.restoreAllMocks(); vi.unstubAllGlobals(); setOverlayVisible('robot-paths', true); });

// Match the stored reference protocol. resolveRobotOrMount intentionally refuses
// an address record without the ComponentReference discriminator.
const componentRef = (address: string, componentType: string): ComponentRef => ({ type: 'ComponentReference', address, componentType });

function fixture(robotFields: Partial<RVRobotIK> = {}) {
  const scene = new Scene(), root = new Group(), target = new Object3D(), plain = new Object3D();
  const group = new Object3D(), robot = new Object3D();
  group.name = 'Motion'; robot.name = 'Robot'; root.add(group, robot);
  root.name = 'Cell'; target.name = 'Pick'; plain.name = 'Plain'; scene.add(root); root.add(target, plain);
  target.userData.realvirtual = { MotionTarget: { CountX: 3, CountZ: 4, Pitch: { x: 100, z: 200 } } };
  setNodeId(root, 'cell'); setNodeId(target, 'point'); setNodeId(plain, 'plain'); setNodeId(group, 'group'); setNodeId(robot, 'robot');
  group.userData.realvirtual.MotionGroup = { Kind: 'Robot', Kinematics: componentRef('#robot', 'RobotIK') };
  target.userData.realvirtual.MotionTarget.Group = componentRef('#group', 'MotionGroup');
  const registry = new NodeRegistry(); registry.registerDocument(root);
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  const robotIK = { node: robot, getPaths: () => [], WristType: 'Spherical', getOpwParams: () => null,
    getJointChain: () => null, hasToolTcp: () => false, getOpwAdapter: () => null, getAxisDrives: () => [],
    externalAxisDeclared: () => false, ...robotFields } as unknown as RVRobotIK;
  registry.register('RobotIK', NodeRegistry.computeNodePath(robot), robotIK);
  const camera = new PerspectiveCamera(50, 1, .01, 100); camera.position.z = 5; camera.updateMatrixWorld();
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 500;
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500 } as DOMRect);
  const gizmoManager = new GizmoOverlayManager(scene), select = vi.fn();
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const emit = (event: string, data?: unknown) => listeners.get(event)?.forEach(cb => cb(data));
  const viewer = { scene, registry, camera, renderer: { domElement: canvas }, pointerPickBlocked: false,
    currentModelRoot: root, signalStore: null, transportManager: null,
    raycastManager: null, selectionManager: { select, primaryNode: null, getSnapshot: () => ({}) }, markRenderDirty: vi.fn(),
    markShadowsDirty() {}, rebuildGroupedBvh() {}, rebuildIKPaths() {}, emit,
    on(event: string, cb: (data: unknown) => void) {
      let set = listeners.get(event); if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(cb); return () => { set.delete(cb); };
    },
    sceneLoadGate: { loading: false }, placements: { state: 'idle' }, whenSceneReady: async () => {},
    getPlugin: () => undefined, isPluginDisabled: () => false } as unknown as RVViewer;
  scene.updateMatrixWorld(true);
  const markers = new MotionTargetMarkers(viewer);
  cleanups.push(() => { markers.clear(); gizmoManager.dispose(); canvas.remove(); });
  Object.assign(viewer, { gizmoManager });
  const create = vi.spyOn(gizmoManager, 'create');
  markers.sync(); markers.frame(); scene.updateMatrixWorld(true);
  const handles = () => [...drawnRobotPoints].filter(([, point]) => point.node === target).map(([handle]) => handle);
  return { scene, root, target, plain, group, robot, registry, camera, canvas, viewer, markers, create, handles, select, emit, listeners };
}

describe('MotionTarget marker overlays without a PLC', () => {
  it('draws every grid point, one hollow pick handle and a name, with IK marker options', () => {
    const f = fixture();
    const calls = f.create.mock.calls.filter(([, options]) => options.shape === 'sprite');
    expect(calls).toHaveLength(12); expect(f.handles()).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ size: .28, opacity: .95, color: PATH_REACH_COLOR.unknown,
      depthTest: false, renderOrder: 9998, category: 'robot-paths', attachToNode: true, excludeFromRaycast: true, resolveAncestors: true });
    expect(calls.slice(1).every(([, options]) => options.size! < .28)).toBe(true);
    expect(f.create.mock.calls.filter(([, options]) => options.shape === 'text').map(([, options]) => options.text)).toEqual(['Pick']);
    expect(f.create.mock.calls.some(([node]) => node === f.plain)).toBe(false);
    expect(f.handles()[0].root.parent).toBe(f.scene);
    expect(f.handles()[0].root.layers.mask).toBe(1 << HIGHLIGHT_OVERLAY_LAYER);
    expect(f.target.children).toHaveLength(0);
    expect(f.handles()[0].root.scale.x / worldPerPixelAtDepth(f.camera, 500, f.handles()[0].root.position)).toBeCloseTo(PATH_POINT_BUBBLE_PX);
    expect(drawnRobotPoints.get(f.handles()[0])).toMatchObject({ node: f.target, path: f.group, robot: f.robot });
  });

  it('press selects the target, hover owns its cursor, hidden overlays cannot pick', () => {
    const f = fixture(), picker = new RobotPointMarkers(f.viewer);
    pointMarkerGizmos.set(f.scene, () => null);
    cleanups.push(() => { picker.dispose(); pointMarkerGizmos.delete(f.scene); });
    const event = () => new PointerEvent('pointerdown', { clientX: 250, clientY: 250, button: 0, pointerId: 7 });
    expect(picker.pick(event())).toBe(f.target);
    picker.hover(event()); expect(f.canvas.style.cursor).toBe('pointer');
    expect(f.handles()[0].root.userData._pathPointHovered).toBe(true);
    window.dispatchEvent(event()); expect(f.select).toHaveBeenCalledWith(f.registry.getPathForNode(f.target));
    setOverlayVisible('robot-paths', false); expect(picker.pick(event())).toBeNull();
    setOverlayVisible('robot-paths', true); f.root.visible = false; expect(picker.pick(event())).toBeNull();
  });

  it('follows translation and ancestor shear without rebuilding, updates names, and rebuilds edited grids once', () => {
    const f = fixture(), first = f.handles()[0], created = f.create.mock.calls.length;
    f.target.position.x = 1; f.root.scale.set(2, 3, 4); f.target.rotation.y = .3;
    f.scene.updateMatrixWorld(true); f.markers.frame();
    expect(first.root.position.distanceTo(new Vector3().setFromMatrixPosition(f.target.matrixWorld))).toBeLessThan(1e-10);
    f.markers.frame(); expect(f.create).toHaveBeenCalledTimes(created);
    const labelIndex = f.create.mock.calls.findIndex(([, options]) => options.shape === 'text');
    const updateLabel = vi.spyOn(f.create.mock.results[labelIndex].value, 'update');
    f.target.name = 'AbovePick'; f.markers.frame();
    expect(updateLabel).toHaveBeenCalledWith({ text: 'AbovePick' });
    f.target.userData.realvirtual.MotionTarget.CountX = 2; f.markers.frame();
    expect(f.handles()).toHaveLength(1);
    expect(f.create.mock.calls.filter(([, options]) => options.shape === 'sprite')).toHaveLength(20);
  });

  it('removes components, adds them, removes placements before detachment and releases every handle', () => {
    const f = fixture(); delete f.target.userData.realvirtual.MotionTarget; f.markers.sync();
    expect(f.handles()).toHaveLength(0);
    f.target.userData.realvirtual.MotionTarget = {}; f.markers.sync(); expect(f.handles()).toHaveLength(1);
    f.markers.remove(f.root); f.markers.sync(); expect(f.handles()).toHaveLength(0);
    f.markers.add(f.root); f.markers.sync(); expect(f.handles()).toHaveLength(1);
    f.markers.clear(); expect(f.handles()).toHaveLength(0);
    expect(f.scene.children).toEqual([f.root]);
  });

  it('lets the existing selected-node or group preview draw grid extras once, and restores them on hide or disable', () => {
    const f = fixture(), previewRoot = new Group(); f.scene.add(previewRoot);
    cleanups.push(() => previewRoot.removeFromParent());
    const preview = { id: 'motion-target-grid-preview', markers: { node: f.target, root: previewRoot, count: 12 },
      groupMarkers: new Map<Object3D, { root: Object3D; count: number }>() };
    const disabled = vi.fn(() => false);
    Object.assign(f.viewer, { getPlugin: () => preview, isPluginDisabled: disabled });
    const extras = f.create.mock.results.slice(1, 12).map(result => result.value.root as Object3D);
    f.markers.sync(); expect(extras.every(root => !root.visible)).toBe(true); expect(f.handles()[0].root.visible).toBe(true);
    previewRoot.visible = false; f.markers.frame(); expect(extras.every(root => root.visible)).toBe(true);
    previewRoot.visible = true; disabled.mockReturnValue(true); f.markers.frame(); expect(extras.every(root => root.visible)).toBe(true);
    disabled.mockReturnValue(false); preview.markers.node = f.plain;
    preview.groupMarkers.set(f.target, { root: previewRoot, count: 12 });
    f.markers.frame(); expect(extras.every(root => !root.visible)).toBe(true);
  });

  it('follows the editor.transform document operation and undo with unchanged NodeId and one history step', async () => {
    const f = fixture(), doc = scratchAssetDocument(f.viewer, 'MotionTarget');
    cleanups.push(() => doc.dispose());
    const id = getNodeId(f.target), path = f.registry.getPathForNode(f.target)!;
    const first = f.handles()[0], extra = f.create.mock.results[1].value.root as Object3D;
    const before = extra.position.clone();
    await doc.transformNode(path, { position: [1, 2, 3], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
      { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] });
    await doc.whenIdle(); f.scene.updateMatrixWorld(true); f.markers.frame();
    expect(doc.ops).toHaveLength(1); expect(first.root.position.toArray()).toEqual([1, 2, 3]);
    expect(extra.position.clone().sub(before).toArray()).toEqual([1, 2, 3]); expect(getNodeId(f.target)).toBe(id);
    await doc.undo(); f.scene.updateMatrixWorld(true); f.markers.frame();
    expect(first.root.position.length()).toBe(0); expect(extra.position.distanceTo(before)).toBeLessThan(1e-10);
    expect(getNodeId(f.target)).toBe(id);
  });

  it('keeps object ownership and labels across document rename, reparent and undo', async () => {
    const f = fixture(), doc = scratchAssetDocument(f.viewer, 'MotionTargetIdentity');
    cleanups.push(() => doc.dispose());
    const first = f.handles()[0], id = getNodeId(f.target);
    doc.renameNode('Cell/Pick', 'AbovePick', 'Pick'); await doc.whenIdle(); f.markers.sync();
    expect(f.registry.getPathForNode(f.target)).toBe('Cell/AbovePick'); expect(f.handles()[0]).toBe(first);
    await doc.reparentNodes(['Cell/AbovePick'], 'Cell/Motion'); f.markers.sync();
    expect(f.registry.getPathForNode(f.target)).toBe('Cell/Motion/AbovePick');
    expect(drawnRobotPoints.get(first)).toMatchObject({ node: f.target, path: f.group, robot: f.robot });
    expect(getNodeId(f.target)).toBe(id); expect(f.handles()[0]).toBe(first);
    await doc.undo(); await doc.undo(); f.markers.sync();
    expect(f.registry.getPathForNode(f.target)).toBe('Cell/Pick'); expect(getNodeId(f.target)).toBe(id);
  });

  it('draws all component-bearing nodes and drops disposed runtime components even before their extras are removed', () => {
    const f = fixture(); f.plain.userData.realvirtual.MotionTarget = {}; f.markers.sync();
    expect([...drawnRobotPoints.values()].filter(point => point.node === f.target || point.node === f.plain)).toHaveLength(2);
    const component = { node: f.target, disposed: false };
    f.registry.register('MotionTarget', f.registry.getPathForNode(f.target)!, component);
    component.disposed = true; f.markers.frame(); expect(f.handles()).toHaveLength(0);
    component.disposed = false; f.markers.sync(); expect(f.handles()).toHaveLength(1);
  });

  it('exports only authored nodes and extras while the markers are visible', async () => {
    const f = fixture(), extras = JSON.stringify(f.target.userData), id = getNodeId(f.target);
    const bytes = await exportAssetGlb(f.root, 'Cell');
    const length = new DataView(bytes).getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length)));
    // The identity-transform asset root is the glTF scene, not an extra node.
    // Assert its label/identity there while keeping exact authored-content and
    // synthetic-exclusion checks at both scene and node level.
    expect(json.scenes).toHaveLength(1);
    const exportedScene = json.scenes[json.scene ?? 0];
    expect(exportedScene.name).toBe('Cell');
    expect(exportedScene.extras.realvirtual.NodeId).toBe(getNodeId(f.root));
    expect(json.nodes.map((node: { name: string }) => node.name).sort()).toEqual(['Motion', 'Pick', 'Plain', 'Robot']);
    expect(exportedScene.nodes.map((index: number) => json.nodes[index].name).sort()).toEqual(['Motion', 'Pick', 'Plain', 'Robot']);
    for (const node of [...json.scenes, ...json.nodes]) {
      expect(node.extras?._rvGizmo).toBeUndefined(); expect(node.extras?._rvSynthetic).toBeUndefined();
    }
    expect(JSON.stringify(f.target.userData)).toBe(extras); expect(getNodeId(f.target)).toBe(id);
    expect(f.handles()).toHaveLength(1);
  });

  it('defers discovery until scene readiness, follows editor events, and releases subscriptions on dispose', async () => {
    const f = fixture(); f.markers.clear();
    let ready!: () => void;
    Object.assign(f.viewer, { whenSceneReady: () => new Promise<void>(resolve => { ready = resolve; }) });
    const plugin = new IKPathVisualizerPlugin(); plugin.init(f.viewer);
    cleanups.push(() => plugin.dispose());
    plugin.onModelLoaded(); expect(f.handles()).toHaveLength(0);
    ready(); await Promise.resolve(); expect(f.handles()).toHaveLength(1);
    delete f.target.userData.realvirtual.MotionTarget;
    f.emit('editor-structure-changed'); await Promise.resolve(); expect(f.handles()).toHaveLength(0);
    f.target.userData.realvirtual.MotionTarget = {};
    f.emit('editor-structure-changed'); await Promise.resolve(); expect(f.handles()).toHaveLength(1);
    plugin.onModelCleared(); expect(f.handles()).toHaveLength(0);
    plugin.onModelLoaded(); plugin.dispose(); ready(); await Promise.resolve(); expect(f.handles()).toHaveLength(0);
    expect([...f.listeners.values()].every(set => set.size === 0)).toBe(true);
  });

  it('ignores a superseded model readiness callback and restores markers after reload and toggling', async () => {
    const f = fixture(); f.markers.clear();
    const ready: Array<() => void> = [];
    Object.assign(f.viewer, { whenSceneReady: () => new Promise<void>(resolve => { ready.push(resolve); }) });
    const plugin = new IKPathVisualizerPlugin(); plugin.init(f.viewer);
    cleanups.push(() => plugin.dispose());
    plugin.onModelLoaded(); plugin.onModelCleared(); plugin.onModelLoaded();
    ready[0](); await Promise.resolve(); expect(f.handles()).toHaveLength(0);
    ready[1](); await Promise.resolve(); expect(f.handles()).toHaveLength(1);
    plugin.onDeactivate(); expect(f.handles()).toHaveLength(0);
    plugin.onActivate(f.viewer); expect(f.handles()).toHaveLength(1);
    ready[2](); await Promise.resolve(); expect(f.handles()).toHaveLength(1);
    plugin.dispose(); expect(f.handles()).toHaveLength(0);
  });

  // Round 2 regressions: added before the appearance/reach implementation.
  it('draws a transparent-centred bubble at the IK bubble diameter, with no ordinal', () => {
    const f = fixture(), sprite = f.handles()[0].root as Sprite;
    expect(sprite).toBeInstanceOf(Sprite);
    const texture = sprite.material.map!, canvas = texture.image as HTMLCanvasElement;
    const context = canvas.getContext('2d')!;
    expect(context.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3]).toBe(0);
    expect(context.getImageData(canvas.width - 8, canvas.height / 2, 1, 1).data[3]).toBeGreaterThan(0);
    expect(sprite.material.toneMapped).toBe(false);
    expect(sprite.scale.x / worldPerPixelAtDepth(f.camera, 500, sprite.position)).toBeCloseTo(PATH_POINT_BUBBLE_PX);
    const dispose = vi.spyOn(texture, 'dispose');
    f.markers.clear(); f.markers.clear(); expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each(['robot.pointTriad', 'path.visual'])('uses the IK triad batch only with gate %s and releases it on gate-off', gate => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const previous = robotTools.current, triads = new RobotPointTriads();
    robotTools.current = { ...previous, pointTriads: triads } as RobotTools;
    cleanups.push(() => { robotTools.current = previous; });
    const add = vi.spyOn(triads, 'add'), remove = vi.spyOn(triads, 'remove'), f = fixture();
    expect(add).not.toHaveBeenCalled();
    vi.stubGlobal('__RV_RELEASED_GATES__', [gate]); f.markers.frame();
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][2]).toHaveLength(12);
    const paths = (triads as unknown as { paths: Map<object, { visual: PathVisual }> }).paths;
    const visual = [...paths.values()][0].visual;
    expect(visual.triads).toBeInstanceOf(PoseTriad); expect(visual.triads.count).toBe(12);
    expect(visual.triads.line.parent).toBe(f.scene);
    triads.frame(f.camera, 500, 500); expect(visual.triads.line.geometry.instanceCount).toBe(36);
    const created = add.mock.calls.length; f.markers.frame(); expect(add).toHaveBeenCalledTimes(created);
    vi.stubGlobal('__RV_RELEASED_GATES__', []); f.markers.frame();
    expect(remove).toHaveBeenCalled(); expect(visual.triads.line.parent).toBeNull();
    expect(paths.size).toBe(0); expect(f.handles()).toHaveLength(1);
  });

  function solvableFixture() {
    // Deterministic solver oracle for routing/pose/colour plumbing, not solver accuracy.
    vi.spyOn(ikSolverRegistry, 'available', 'get').mockReturnValue(true);
    vi.spyOn(ikSolverRegistry, 'canSolveCobot', 'get').mockReturnValue(true);
    vi.spyOn(ikSolverRegistry, 'wouldGrantLiveSolve').mockReturnValue(true);
    const solve = vi.spyOn(ikSolverRegistry, 'solveCobot').mockImplementation((_chain, p) =>
      [{ angles: [0, 0, 0, 0, 0, 0], reachable: p[0] < 1 }] as ReturnType<typeof ikSolverRegistry.solveCobot>);
    const f = fixture({ WristType: 'NonSpherical',
      getOpwParams: () => ({ a1: .1, a2: 0, b: 0, c1: .3, c2: .5, c3: .4, c4: .1,
        elbowInUnityX: false, toolOffset: [0, 0, 0] }),
      getJointChain: () => ({} as NonNullable<ReturnType<RVRobotIK['getJointChain']>>) });
    const color = () => (f.handles()[0].root as Sprite).material.color.getHex();
    return { ...f, solve, color };
  }

  it('checks point zero and every grid pose without a PLC, caches idle reach, and recolours moved targets', () => {
    const f = solvableFixture(); expect(f.solve).toHaveBeenCalledTimes(12); expect(f.color()).toBe(PATH_REACH_COLOR.reachable);
    for (const result of f.create.mock.results.slice(0, 12)) expect((result.value.root as Sprite).material.color.getHex()).toBe(PATH_REACH_COLOR.reachable);
    f.markers.frame(); f.markers.sync(); expect(f.solve).toHaveBeenCalledTimes(12);
    f.target.position.x = 2; f.scene.updateMatrixWorld(true); f.markers.frame();
    expect(f.solve).toHaveBeenCalledTimes(24); expect(f.color()).toBe(PATH_REACH_COLOR.unreachable);
    f.markers.frame(); expect(f.solve).toHaveBeenCalledTimes(24);
    f.target.position.x = 0; f.robot.position.x = -3; f.scene.updateMatrixWorld(true); f.markers.frame();
    expect(f.color()).toBe(PATH_REACH_COLOR.unreachable); expect(f.solve).toHaveBeenCalledTimes(36);
  });

  it('keeps unhonoured frame, rail, configuration and coordinate definitions unknown instead of guessing', () => {
    const f = solvableFixture(), raw = f.target.userData.realvirtual.MotionTarget;
    for (const [field, value] of [
      ['Frame', componentRef('#tracking-frame', 'MotionFrame')], ['Rail', 10], ['Configuration', 'ElbowUp'], ['CoordSystem', 'invalid'],
    ] as const) {
      raw[field] = value; f.markers.frame();
      expect(f.color()).toBe(PATH_REACH_COLOR.unknown); delete raw[field];
    }
    expect(f.solve).toHaveBeenCalledTimes(12);
    for (const system of ['MCS', 'WCS', 'PCS']) {
      raw.CoordSystem = system; f.markers.frame(); expect(f.color()).toBe(PATH_REACH_COLOR.reachable);
    }
  });

  it('colours grid points from their individual poses rather than repeating point zero', () => {
    const f = solvableFixture(); f.target.position.x = 1.15;
    f.scene.updateMatrixWorld(true); f.markers.frame();
    const colors = f.create.mock.results.slice(0, 12).map(result => (result.value.root as Sprite).material.color.getHex());
    expect(colors).toEqual(Array.from({ length: 4 }, () => [
      PATH_REACH_COLOR.unreachable, PATH_REACH_COLOR.unreachable, PATH_REACH_COLOR.reachable,
    ]).flat());
  });

  it('refreshes unknown reach when the solver registration changes, without solving idle frames', () => {
    const f = solvableFixture();
    let revision = ikSolverRegistry.registrationRevision;
    vi.spyOn(ikSolverRegistry, 'registrationRevision', 'get').mockImplementation(() => revision);
    vi.spyOn(ikSolverRegistry, 'available', 'get').mockReturnValue(false);
    revision++; f.markers.frame(); expect(f.color()).toBe(PATH_REACH_COLOR.unknown);
    expect(f.solve).toHaveBeenCalledTimes(12);
    vi.spyOn(ikSolverRegistry, 'available', 'get').mockReturnValue(true);
    revision++; f.markers.frame(); expect(f.color()).toBe(PATH_REACH_COLOR.reachable);
    f.markers.frame(); expect(f.solve).toHaveBeenCalledTimes(24);
    const robot = f.registry.componentOn<RVRobotIK>(f.robot, 'RobotIK')!;
    vi.spyOn(robot, 'externalAxisDeclared').mockReturnValue(true);
    f.markers.invalidateReach(); f.markers.frame();
    expect(f.color()).toBe(PATH_REACH_COLOR.unknown); expect(f.solve).toHaveBeenCalledTimes(24);
  });
});
