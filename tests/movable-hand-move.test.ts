// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Raycaster, Vector3, type Mesh } from 'three';
import { bodyNode, plainGroup, bakeCollisionScene } from './collision-fixture';
import { withComponent } from './fixtures/bake-fixture';
import { freezeStaticMatrices } from '../src/core/engine/rv-freeze-static';
import { movableFixture } from './helpers/movable-hand-fixture';
import { MovableHandInteraction, HandMoveProjection, type HandMoveHost } from '../src/core/engine/rv-hand-move-gesture';
import { MovableHandDrag, requireMovable } from '../src/core/engine/rv-hand-move';
import { SelectionManager } from '../src/core/engine/rv-selection-manager';
import { TransformGizmo } from '../src/core/engine/rv-transform-gizmo';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineMovableFeature } from '../src/features/movable.register';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { RaycastManager } from '../src/core/engine/rv-raycast-manager';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMovableCommandsRegistered } from '../src/core/hmi/movable-command-descriptors';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { getProblems } from '../src/core/hmi/problems-store';
import { __resetCollisionAlertStore, getCollisionAlertSnapshot } from '../src/core/hmi/collision-alert-store';
import { collisionKernelRegistry } from '../src/core/engine/rv-collision-kernel-port';
import { refreshWorldMatricesDeep } from '../src/core/engine/rv-node-transform';
import { browserKernel, enableKernelForTest } from '../../realvirtual-WebViewer-Private~/tests/collision-kernel-browser-fixture';

const cleanup: Array<() => void> = [];
beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['movable.handMove']); __resetCollisionAlertStore(); collisionKernelRegistry.reset(); });
afterEach(() => { for (const off of cleanup.splice(0).reverse()) off(); setRemoteOwnershipActive(false); vi.unstubAllGlobals(); });

async function scene() {
  const crate = withComponent(bodyNode('drag_crate', { role: 'Environment', at: [-3, 0, 0], size: [1, 1, 1] }), 'Movable', { Axes: 'XZ', ResetOnStop: false });
  const s = await bakeCollisionScene(plainGroup('Cell', crate,
    bodyNode('Robot', { role: 'Robot', at: [0, 0, 0], size: [1, 1, 1] })));
  freezeStaticMatrices(s.template);
  const f = movableFixture(s.template, s.node('drag_crate'));
  const canvas = document.createElement('canvas'); canvas.width = 800; canvas.height = 600;
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:600px'; document.body.appendChild(canvas);
  const camera = new PerspectiveCamera(60, 800 / 600, 0.01, 100);
  camera.position.set(-3, 5, 7); camera.lookAt(-3, 0, 0); camera.updateMatrixWorld(true);
  const rm = new RaycastManager({ domElement: canvas }, () => camera, s.scene, f.registry,
    { highlight() {}, highlightInstancedMU() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager, { emit() {} });
  const backend = new PickBackend(s.bakeRegistry); rm.addBackend(backend);
  rm.enableHoverType('Movable', true);
  let controls = true;
  const host = Object.assign(f.viewer, {
    canvas, camera, blocked: false, hoveredNode: f.node as Object3D | null,
    pick: (event: { clientX: number; clientY: number }) => rm.raycastForRVNodeDetailed(event), controlsEnabled: () => controls, cursorFallback: () => 'pointer',
    setControlsEnabled: (value: boolean) => { controls = value; }, markDirty() {},
  }) as unknown as HandMoveHost;
  const interaction = new MovableHandInteraction(host); interaction.activate(); await interaction.sceneReady();
  const commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
  s.manager.register(f.node, 'Environment'); s.manager.register(s.node('Robot'), 'Robot');
  s.manager.update(1 / 60);
  const keys = s.manager.bodies.map(body => body.key);
  expect(s.manager.pairStateOf(keys[0], keys[1])?.state).toBe('armed');
  const screen = (point: Vector3) => {
    const ndc = point.clone().project(camera), rect = canvas.getBoundingClientRect();
    return { clientX: rect.left + (ndc.x + 1) * rect.width / 2, clientY: rect.top + (1 - ndc.y) * rect.height / 2 };
  };
  const pointer = (type: string, point: { clientX: number; clientY: number }) => canvas.dispatchEvent(new PointerEvent(type, { ...point, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 17, bubbles: true, cancelable: true }));
  cleanup.push(() => { interaction.dispose(); rm.dispose(); f.dispose(); s.manager.dispose(); for (const i of s.bakeRegistry.instances) i.baked.retired = true; s.bakeRegistry.releaseAll(); canvas.remove(); });
  return { ...s, ...f, canvas, camera, host, interaction, commands, rm, backend, screen, pointer, controls: () => controls };
}

describe('Movable hand movement on the production baked/pick path', () => {
  it('a real pointer drag reaches the drawn mover chunk, matches the command and alarms on the running TS tick', async () => {
    const s = await scene();
    let chunk: Mesh | undefined;
    s.template.traverse(node => { if ((node as Mesh).isMesh && node.name.startsWith('mover:') && node.name.includes('drag_crate')) chunk = node as Mesh; });
    expect(chunk).toBeDefined(); const drawnStart = new Vector3().setFromMatrixPosition(chunk!.matrixWorld);
    const start = s.screen(new Vector3(-3, 0, 0));
    const hit = s.rm.raycastForRVNodeDetailed(start)!; expect(hit.path).toContain('drag_crate');
    const destination = new Vector3(0.3, 0, 0.05);
    const end = s.screen(new Vector3().fromArray(hit.hitPoint).add(destination.clone().sub(s.node.position)));
    const picks = vi.spyOn(s.rm, 'raycastForRVNodeDetailed');
    s.pointer('pointerdown', start); s.pointer('pointermove', end); s.pointer('pointerup', end);
    expect(picks).toHaveBeenCalledTimes(1);
    expect(s.node.position.distanceTo(destination)).toBeLessThan(1e-5);
    const drawnEnd = new Vector3().setFromMatrixPosition(chunk!.matrixWorld);
    expect(drawnEnd.clone().sub(drawnStart).distanceTo(new Vector3(3.3, 0, 0.05))).toBeLessThan(1e-5);
    s.manager.update(1 / 60); expect(s.manager.activePairs).toHaveLength(1); expect(s.highlight.current).toContain(s.node);
    const gesturePosition = s.node.position.clone();
    expect((await s.commands.execute('movable.reset', { path: 'Cell/drag_crate' }, { viewer: s.asViewer(), origin: 'mcp' })).ok).toBe(true);
    s.manager.reset(); s.manager.update(1 / 60); expect(s.manager.activePairs).toHaveLength(0);
    const command = await s.commands.execute('movable.move', { path: 'Cell/drag_crate', positionMm: [300, 0, 50] }, { viewer: s.asViewer(), origin: 'mcp' });
    expect(command.ok).toBe(true); expect(s.node.position.distanceTo(gesturePosition)).toBeLessThan(1e-5);
    s.manager.update(1 / 60);
    expect(s.manager.activePairs).toHaveLength(1); expect(s.highlight.current).toContain(s.node);
    expect(getCollisionAlertSnapshot().pairs).toHaveLength(1);
    expect(s.controls()).toBe(true);
  });
  it('uses warmed commercial geometry and executes the provider after movable.move', async () => {
    const restore = enableKernelForTest(); cleanup.push(restore);
    const session = await browserKernel({ syncBuild: true }); cleanup.push(() => session.dispose());
    const s = await scene();
    // scene() resets no provider: beforeEach does so before browserKernel is installed.
    for (const body of s.manager.bodies) for (const part of body.parts) session.acquire(part);
    const calls = vi.spyOn(session.provider, 'overlap');
    expect((await s.commands.execute('movable.move', { path: 'Cell/drag_crate', positionMm: [300, 0, 50] }, { viewer: s.asViewer(), origin: 'mcp' })).ok).toBe(true);
    s.manager.update(1 / 60);
    expect(collisionKernelRegistry.provider).toBe(session.provider);
    expect(calls.mock.results.some(call => call.type === 'return' && call.value === 1)).toBe(true);
    expect(s.manager.activePairs).toHaveLength(1); expect(s.highlight.current).toContain(s.node); expect(getCollisionAlertSnapshot().pairs).toHaveLength(1);
  });
  it.each(['simulation-reset', 'mode-changing', 'layout-content-removed', 'pointercancel', 'lostpointercapture', 'escape', 'remote', 'disabled', 'dispose'])('restores the full start pose on %s', async event => {
    const s = await scene(), start = s.node.position.clone(), rotation = s.node.quaternion.clone();
    const press = s.screen(new Vector3(-3, 0, 0));
    s.pointer('pointerdown', press); s.pointer('pointermove', { clientX: press.clientX + 70, clientY: press.clientY });
    expect(s.node.position.distanceTo(start)).toBeGreaterThan(0.01);
    if (event === 'pointercancel' || event === 'lostpointercapture') s.pointer(event, press);
    else if (event === 'escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    else if (event === 'remote') { setRemoteOwnershipActive(true); s.interaction.frame(); }
    else if (event === 'disabled') { s.movable.Enabled = false; s.interaction.frame(); }
    else if (event === 'dispose') s.interaction.dispose();
    else s.events.emit(event, {});
    expect(s.node.position.equals(start)).toBe(true); expect(s.node.quaternion.equals(rotation)).toBe(true); expect(s.controls()).toBe(true);
    expect(s.canvas.style.cursor).not.toBe('grabbing');
  });
  it.each(['gate', 'editor'])('silently ignores a click when %s is unavailable', async state => {
    const s = await scene();
    if (state === 'gate') vi.stubGlobal('__RV_RELEASED_GATES__', []);
    else s.viewer.modes.activeMode = 'editor';
    const picks = vi.spyOn(s.rm, 'raycastForRVNodeDetailed'), before = s.node.position.clone();
    const problems = getProblems().slice();
    const press = s.screen(new Vector3(-3, 0, 0));
    s.pointer('pointerdown', press); s.pointer('pointerup', press);
    expect(picks).not.toHaveBeenCalled(); expect(getProblems()).toEqual(problems);
    expect(s.node.position.equals(before)).toBe(true);
  });
  it.each(['disabled', 'Drive', 'FreeBody', 'MU', 'DESParticipant', 'KinematicMechanism'])('shows the pointer refusal for %s', async state => {
    const s = await scene(), before = s.node.position.clone();
    if (state === 'editor') s.viewer.modes.activeMode = 'editor';
    else if (state === 'disabled') s.movable.Enabled = false;
    else if (state === 'remote') setRemoteOwnershipActive(true);
    else s.root.userData.realvirtual = { [state]: {} };
    const press = s.screen(new Vector3(-3, 0, 0)); s.pointer('pointerdown', press);
    s.pointer('pointermove', { clientX: press.clientX + 70, clientY: press.clientY }); s.pointer('pointerup', press);
    const code = state === 'editor' ? 'movable-mode' : state === 'disabled' ? 'movable-disabled' : state === 'remote' ? 'movable-remote' : 'movable-not-free';
    expect(getProblems().some(problem => problem.componentType === 'Movable' && problem.detail.includes(code))).toBe(true);
    expect(s.node.position.equals(before)).toBe(true);
  });
  it('replaces conflicts on scene-ready and retires model-scoped Problems on clear', async () => {
    const s = await scene(); s.root.userData.realvirtual = { Drive: {} };
    await s.interaction.sceneReady();
    expect(getProblems().some(problem => problem.code === 'movable-transform-conflict')).toBe(true);
    delete s.root.userData.realvirtual.Drive; await s.interaction.sceneReady();
    expect(getProblems().some(problem => problem.code === 'movable-transform-conflict')).toBe(false);
    s.root.userData.realvirtual = { FreeBody: {} }; await s.interaction.sceneReady(); s.interaction.clearModel();
    expect(getProblems().some(problem => problem.componentType === 'Movable')).toBe(false);
  });
  it('keeps the grab offset and parent-frame projection with a rotated parent', async () => {
    const s = await scene(); s.root.rotation.y = Math.PI / 3; s.root.updateMatrix(); refreshWorldMatricesDeep(s.root);
    s.movable.SnapMm = 10;
    const drag = new MovableHandDrag(requireMovable(s.node, s.asViewer()), s.asViewer());
    const parent = s.root.matrixWorld;
    const grab = new Vector3(-2.8, 0.5, 0.3).applyMatrix4(parent);
    const raycaster = new Raycaster(grab.clone().add(new Vector3(0, 5, 2)), grab.clone().sub(grab.clone().add(new Vector3(0, 5, 2))).normalize());
    const projection = new HandMoveProjection(drag, grab, raycaster.ray);
    const delta = new Vector3(0.123, 0, 0.237).transformDirection(parent).multiplyScalar(Math.hypot(0.123, 0.237));
    raycaster.ray.origin.add(delta);
    drag.move(projection.position(raycaster.ray)!);
    expect(s.node.position.x).toBeCloseTo(-2.88, 6); expect(s.node.position.z).toBeCloseTo(0.24, 6); expect(s.node.position.y).toBe(0);
    drag.cancel();
  });
  it.each(['X', 'Y', 'Z'] as const)('projects a single %s axis through closestOnAxis under a rotated parent', async axis => {
    const s = await scene(); s.root.rotation.y = Math.PI / 3; s.root.updateMatrix(); refreshWorldMatricesDeep(s.root);
    s.movable.Axes = axis; s.movable.SnapMm = 10;
    const drag = new MovableHandDrag(requireMovable(s.node, s.asViewer()), s.asViewer());
    const grab = s.node.position.clone().add(new Vector3(0.2, 0.5, 0.3)).applyMatrix4(s.root.matrixWorld);
    const ray = new Raycaster(grab.clone().add(new Vector3(1, 5, 2)), new Vector3(-1, -5, -2).normalize()).ray;
    const projection = new HandMoveProjection(drag, grab, ray);
    const delta = new Vector3(); delta[axis.toLowerCase() as 'x' | 'y' | 'z'] = 0.123;
    const worldDelta = delta.clone().applyMatrix4(s.root.matrixWorld).sub(new Vector3().applyMatrix4(s.root.matrixWorld));
    ray.origin.add(worldDelta); drag.move(projection.position(ray)!);
    const expected = drag.start.position.clone(); expected[axis.toLowerCase() as 'x' | 'y' | 'z'] = s.movable.snap(expected[axis.toLowerCase() as 'x' | 'y' | 'z'] + 0.123);
    expect(s.node.position.distanceTo(expected)).toBeLessThan(1e-6); drag.cancel();
  });
  it('loads the real component feature and releases it on model clear and disable', async () => {
    const s = await scene(); s.interaction.dispose();
    let plugin: RVViewerPlugin | undefined;
    const viewer = Object.assign(s.viewer, {
      getPlugin: () => plugin,
      use: (value: RVViewerPlugin) => {
        plugin = value;
        value.init?.(viewer as unknown as RVViewer, { handMove: s.host, events: s.events } as never);
      },
    });
    const loader = new FeatureLoader(viewer as unknown as RVViewer);
    defineMovableFeature(loader);
    expect(loader.isActive('movable')).toBe(false);
    await loader.ensure('movable', 'component:Movable');
    expect(loader.isActive('movable')).toBe(true); expect(plugin?.id).toBe('movable');
    await plugin?.onModelLoaded?.({} as never, viewer as unknown as RVViewer);
    await Promise.resolve();
    const press = s.screen(new Vector3(-3, 0, 0)), start = s.node.position.clone();
    s.pointer('pointerdown', press); s.pointer('pointermove', { clientX: press.clientX + 70, clientY: press.clientY });
    expect(s.controls()).toBe(false);
    plugin?.onModelCleared?.(viewer as unknown as RVViewer);
    expect(s.node.position.equals(start)).toBe(true); expect(s.controls()).toBe(true);
    s.pointer('pointerdown', press); s.pointer('pointermove', { clientX: press.clientX + 70, clientY: press.clientY });
    expect(s.controls()).toBe(false);
    s.events.emit('plugins-changed', { id: 'movable', kind: 'disabled' });
    expect(s.node.position.equals(start)).toBe(true); expect(s.controls()).toBe(true);
    const picks = vi.spyOn(s.rm, 'raycastForRVNodeDetailed'); s.pointer('pointerdown', press);
    expect(picks).not.toHaveBeenCalled(); plugin?.dispose?.();
  });
  it.each([true, false])('window-capture arbitration wins with gizmo registered first=%s', async first => {
    const s = await scene();
    if (first) s.interaction.dispose();
    const controls = { get enabled() { return s.controls(); }, set enabled(value: boolean) { s.host.setControlsEnabled(value); } };
    const proxy = new Object3D(); proxy.position.set(-3, 0, 0); s.scene.add(proxy); proxy.updateMatrixWorld(true);
    const gizmo = new TransformGizmo({ camera: s.camera, renderer: { domElement: s.canvas }, scene: s.scene, controls, markRenderDirty() {}, markShadowsDirty() {} });
    gizmo.attach([proxy]); gizmo.update(); cleanup.push(() => gizmo.dispose());
    if (first) s.interaction.activate();
    const pick = vi.spyOn(s.rm, 'raycastForRVNodeDetailed'), start = s.node.position.clone();
    // The origin ray hits the rx ring with this camera; drag the X shaft instead.
    const press = s.screen(new Vector3(-2.4, 0, 0));
    expect(gizmo.handleAt(new PointerEvent('pointerdown', press))).toBe('x');
    s.pointer('pointerdown', press);
    expect(gizmo.isDragging).toBe(true); expect(pick).not.toHaveBeenCalled();
    s.pointer('pointermove', { clientX: press.clientX + 70, clientY: press.clientY });
    expect(proxy.position.distanceTo(new Vector3(-3, 0, 0))).toBeGreaterThan(0.01);
    s.pointer('pointerup', press);
    expect(gizmo.isDragging).toBe(false); expect(s.node.position.equals(start)).toBe(true); expect(s.controls()).toBe(true);
  });
  it('passes a stationary click through without moving or snapping', async () => {
    const s = await scene(); s.movable.SnapMm = 100;
    s.node.position.x = -3.023; s.node.updateMatrix(); refreshWorldMatricesDeep(s.root);
    const selection = new SelectionManager();
    selection.init({ registry: s.registry, highlighter: { highlightSelection() {}, clearSelection() {} }, emit() {} } as never);
    cleanup.push(() => selection.dispose());
    const before = s.node.position.clone(), click = vi.fn(() => selection.select('Cell/drag_crate'));
    s.canvas.addEventListener('pointerup', click, { once: true });
    const press = s.screen(new Vector3(-3.023, 0, 0));
    s.pointer('pointerdown', press); s.pointer('pointerup', press);
    expect(click).toHaveBeenCalledTimes(1); expect(selection.getSnapshot().selectedPaths).toEqual(['Cell/drag_crate']); expect(s.node.position.equals(before)).toBe(true);
    expect(s.controls()).toBe(true);
  });
  it.each(['move', 'reset'] as const)('a command %s cancels a live drag before writing', async action => {
    const s = await scene(), press = s.screen(new Vector3(-3, 0, 0));
    s.pointer('pointerdown', press); s.pointer('pointermove', { clientX: press.clientX + 70, clientY: press.clientY });
    expect(s.controls()).toBe(false);
    expect((await s.commands.execute(`movable.${action}`, { path: 'Cell/drag_crate', positionMm: [200, 0, 400] }, { viewer: s.asViewer(), origin: 'mcp' })).ok).toBe(true);
    const result = s.node.position.clone(); expect(s.controls()).toBe(true);
    s.pointer('pointermove', { clientX: press.clientX + 140, clientY: press.clientY }); s.pointer('pointerup', press);
    expect(s.node.position.equals(result)).toBe(true);
  });
  it('pointermove on a large registry performs no inventory scan and suppresses hover', async () => {
    const s = await scene();
    for (let i = 0; i < 10000; i++) { const n = new Object3D(); s.root.add(n); s.registry.registerNode(`Cell/extra${i}`, n); }
    await s.interaction.sceneReady();
    const scans = vi.spyOn(s.registry, 'forEachNode'), press = s.screen(new Vector3(-3, 0, 0));
    s.pointer('pointerdown', press);
    s.pointer('pointermove', { clientX: press.clientX + 70, clientY: press.clientY });
    expect(scans).not.toHaveBeenCalled(); expect(s.canvas.style.cursor).toBe('grabbing');
    const hoverPick = vi.spyOn(s.backend, 'raycast');
    s.canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: 700, clientY: 100, pointerId: 99, bubbles: true }));
    expect(hoverPick).not.toHaveBeenCalled(); expect(s.rm.hoveredNode).toBeNull();
    expect(s.canvas.style.cursor).toBe('grabbing');
    s.pointer('pointerup', { clientX: press.clientX + 70, clientY: press.clientY });
  });
  it('hover readiness p95 is <= 1 ms and adds no pick or scene scan', async () => {
    const s = await scene();
    for (let i = 0; i < 10000; i++) { const n = new Object3D(); s.root.add(n); s.registry.registerNode(`Cell/extra${i}`, n); }
    await s.interaction.sceneReady();
    const pick = vi.spyOn(s.backend, 'raycast'), scans = vi.spyOn(s.registry, 'forEachNode');
    const measurements: number[] = [];
    for (let n = 0; n < 1200; n++) {
      const t = performance.now(); s.interaction.frame(); if (n >= 200) measurements.push(performance.now() - t);
    }
    measurements.sort((a, b) => a - b);
    const p95 = measurements[Math.ceil(measurements.length * 0.95) - 1];
    console.info(`Movable hover readiness p95=${p95.toFixed(3)}ms, added scene picks=${pick.mock.calls.length}, scans=${scans.mock.calls.length}`);
    expect(p95).toBeLessThanOrEqual(1); expect(pick).not.toHaveBeenCalled(); expect(scans).not.toHaveBeenCalled();
  });
});
