// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Jog handover test exercises the development point editor gizmo.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import { Matrix4, Quaternion, Vector3 } from 'three';
import { authoringRailFixture, INITIAL, MOVED } from './helpers/external-axis-authoring-fixture';
import { fkOracleProvider } from './helpers/robot-fk-oracle';
import { robotJogOf, updateRobotJogs } from '../src/core/engine/rv-robot-jog';
import { stepRobotManualMotions, stopAllRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { editorOwnerOf, pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { claimBound, claimForced, makeSlotId, resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { axisOwner, claimAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { currentRobotToolWorld } from '../src/core/engine/rv-robot-tool-pose';
import { getProblem, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';
import { HIGHLIGHT_OVERLAY_LAYER } from '../src/core/engine/rv-group-registry';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';

const disposers: Array<() => void> = [];
afterEach(() => {
  stopAllRobotManualMotions(); disposers.splice(0).reverse().forEach(f => f());
  releaseAllAxes(); resetSlotAuthority(); resetExternalAxisLinks(); resetProblemsForTests();
  setSceneStore(null as unknown as SceneStore); setActiveEditTarget(null);
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});
async function fixture(withRail = false) {
  const f = await authoringRailFixture(withRail, 'Fixed'); disposers.push(f.boot.h.dispose);
  const viewer = f.viewer;
  viewer.setSimulationPaused('nested-fixture', false);
  f.poseRail(withRail ? 500 : 0); applyAnglesToDrives(f.robot, INITIAL);
  const store = new SceneStore(viewer); setSceneStore(store); disposers.push(() => store.dispose());
  for (const d of createIkCommandDescriptors()) disposers.push(commandRegistry.register(d));
  await commandRegistry.preload(['ik.robot.goTo', 'ik.robot.jog', 'ik.robot.stop', 'ik.path.run']);
  pointEditorDocument.refusal = () => undefined;
  const robotPath = f.registry.getPathForNode(f.robot.node)!;
  const jog = (on: boolean, frame?: 'world' | 'tool') => commandRegistry.execute('ik.robot.jog',
    { robotPath, on, ...(frame ? { frame } : {}) }, { viewer, origin: 'ui' });
  const root = () => viewer.scene.getObjectByName('__rvTransformGizmo')!;
  const ctx = { viewer, node: f.robot.node, contentNode: f.robot.node, nodePath: robotPath, nodeType: 'RobotIK',
    pointer: { x: 100, y: 100 }, mesh: f.robot.node, hitPoint: null } as HoverMenuContext;
  return { ...f, viewer, robotPath, jog, root, ctx, store };
}
type F = Awaited<ReturnType<typeof fixture>>;
function request(f: F, world: Matrix4) {
  const s = robotJogOf(f.robot)!;
  world.decompose(s.target.position, s.target.quaternion, s.target.scale);
  s.target.updateMatrixWorld(true); s.requestPose();
}
function gesture(f: F, destination: Vector3, handle: 'center' | 'x' = 'center') {
  const s = robotJogOf(f.robot)!, start = s.target.position.clone();
  f.viewer.camera.position.copy(start).add(new Vector3(0, 0, 3)); f.viewer.camera.lookAt(start); f.viewer.camera.updateMatrixWorld(true);
  s.gizmo.update();
  const rect = f.viewer.renderer.domElement.getBoundingClientRect();
  const pointer = (position: Vector3) => {
    const p = position.clone().project(f.viewer.camera);
    return new PointerEvent('pointermove', { pointerId: 42, button: 0,
      clientX: rect.left + (p.x + 1) * rect.width / 2, clientY: rect.top + (1 - p.y) * rect.height / 2 });
  };
  // Existing gizmo gesture seam, also used by external-axis-gizmo. Geometry and movement are real.
  const g = s.gizmo as unknown as { beginDrag(e: PointerEvent, handle: 'center' | 'x'): void;
    _onPointerMove(e: PointerEvent): void; _onPointerUp(e: PointerEvent): void };
  g.beginDrag(pointer(start), handle); g._onPointerMove(pointer(destination));
  return { session: s, end: () => g._onPointerUp(pointer(destination)) };
}
describe('robot Jog with the existing overlay gizmo', () => {
  it('profiles Home including the rail, then keeps the new rail position fixed for subsequent Jog solves', async () => {
    const f = await fixture(true), drives = f.robot.getAxisDrives();
    drives.forEach(d => { d.TargetSpeed = 20; }); f.rail.TargetSpeed = 1000;
    expect((await f.jog(true)).ok).toBe(true); const session = robotJogOf(f.robot)!;
    const home = [...drives, f.rail].map(d => d.StartPosition);
    expect((await commandRegistry.execute('ik.robot.goTo', { robotPath: f.robotPath, home: true }, { viewer: f.viewer, origin: 'ui' })).ok).toBe(true);
    expect(f.root().visible).toBe(false);
    stepRobotManualMotions(.25);
    expect(f.rail.currentPosition).toBeGreaterThan(home[6]); expect(f.rail.currentPosition).toBeLessThan(500);
    stepRobotManualMotions(5);
    expect([...drives, f.rail].map(d => d.currentPosition)).toEqual(home);
    expect(robotJogOf(f.robot)).toBe(session); expect(f.root().visible).toBe(true);
    request(f, f.movedWorld); stepRobotManualMotions(.01);
    expect(f.requests.at(-1)).toMatchObject({ mode: 'Fixed', valueMm: home[6] });
    expect(f.rail.currentPosition).toBe(home[6]);
  }, 180_000);
  it('enumerates and previews at the current TCP with a fixed rail, with no op/history/macro writes', async () => {
    const f = await fixture(true), doc = f.store.document, recorder = new MacroRecorder(), book = macroBookOf(doc);
    await f.jog(true);
    stepRobotManualMotions(0); // Establish Jog's drive hold before awaited queries can yield to a real PRE frame.
    const before = [...f.robot.getAxisDrives(), f.rail].map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite]);
    const raw = JSON.stringify(f.robot.node.userData);
    recorder.start(doc, book, 'Configuration', { id: 'configuration-doc', name: 'Configuration' });
    const send = (command: string, args: object = {}) => runCommandStep({ command, args: { robotPath: f.robotPath, ...args },
      viewer: f.viewer, registry: commandRegistry, recorder, doc });
    const configurations = (await send('ik.robot.configurations')).result;
    expect(configurations).toMatchObject({ ok: true, value: { label: '1/1', railMm: 500, expected: expect.any(String) } });
    const expected = (configurations as { value: { expected: string } }).value.expected;
    expect(f.requests.at(-1)).toMatchObject({ mode: 'Fixed', valueMm: 500 });
    expect((await send('ik.robot.previewConfiguration', { solutionIndex: 0, expected })).result).toMatchObject({ ok: true, value: { expected } });
    expect(f.viewer.scene.getObjectByName('__rvRobotGhost')?.visible).toBe(true);
    expect([...f.robot.getAxisDrives(), f.rail].map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite])).toEqual(before);
    const switchResult = await send('ik.robot.switchConfiguration', { solutionIndex: 0, expected });
    expect(switchResult.result.ok).toBe(true); expect(switchResult.recorded).toBe(false);
    stepRobotManualMotions(.01);
    expect(robotJogOf(f.robot)).not.toBeNull(); expect(f.rail.currentPosition).toBe(500);
    await send('ik.robot.stop'); recorder.stop();
    expect(f.viewer.scene.getObjectByName('__rvRobotGhost')).toBeUndefined();
    expect(doc.opCount).toBe(0); expect(doc.canUndo()).toBe(false);
    expect(book.macros.get('Configuration')!.steps).toHaveLength(0); expect(JSON.stringify(f.robot.node.userData)).toBe(raw);
  }, 180_000);
  it('holds a synchronised speed-limited goal through TCP updates, then replaces it and supports Unlimited', async () => {
    const f = await fixture(true), drives = f.robot.getAxisDrives();
    drives.forEach(d => { d.TargetSpeed = 20; });
    const send = (extra: object) => commandRegistry.execute('ik.robot.jog', { robotPath: f.robotPath, on: true, ...extra }, { viewer: f.viewer, origin: 'mcp' });
    expect((await send({ speedPercent: 50 })).ok).toBe(true);
    request(f, f.movedWorld);
    const goal = robotJogOf(f.robot)!.target.matrixWorld.clone();
    const duration = Math.max(...MOVED.map((v, i) => Math.abs(v - INITIAL[i]) / 10));
    let elapsed = 0;
    while (elapsed < duration + .02) {
      const before = drives.map(d => d.currentPosition);
      stepRobotManualMotions(.01); elapsed += .01; updateRobotJogs();
      const u = Math.min(1, elapsed / duration);
      drives.forEach((d, i) => {
        expect(Math.abs(d.currentPosition - before[i])).toBeLessThanOrEqual(.10000001);
        expect(d.currentPosition).toBeCloseTo(INITIAL[i] + (MOVED[i] - INITIAL[i]) * u, 7);
      });
      if (u < .99) expect(robotJogOf(f.robot)!.target.matrixWorld.elements).toEqual(goal.elements);
    }
    expect(f.rail.currentPosition).toBe(500);
    request(f, f.initialWorld); stepRobotManualMotions(.01);
    expect(drives.map(d => d.currentPosition)).not.toEqual(MOVED);
    expect((await send({ speedPercent: null })).ok).toBe(true);
    stepRobotManualMotions(.01);
    expect(drives.map(d => d.currentPosition)).toEqual(INITIAL);
  }, 180_000);
  it.each([undefined, 0, -1, NaN, Infinity])('holds with a named problem for invalid moving TargetSpeed=%s, including during convergence', async speed => {
    const f = await fixture(), drives = f.robot.getAxisDrives();
    drives.forEach(d => { d.TargetSpeed = 20; });
    expect((await commandRegistry.execute('ik.robot.jog', { robotPath: f.robotPath, on: true, speedPercent: 50 }, { viewer: f.viewer, origin: 'ui' })).ok).toBe(true);
    drives[0].TargetSpeed = speed as number;
    request(f, f.movedWorld); stepRobotManualMotions(.01);
    expect(drives.map(d => d.currentPosition)).toEqual(INITIAL);
    expect(robotJogOf(f.robot)!.reason).toContain(drives[0].node.name);
    drives[0].TargetSpeed = 20; stepRobotManualMotions(.01);
    const before = drives.map(d => d.currentPosition);
    expect(before).not.toEqual(INITIAL);
    drives[0].TargetSpeed = speed as number; stepRobotManualMotions(.01); updateRobotJogs();
    expect(drives.map(d => d.currentPosition)).toEqual(before);
    expect(getProblem(`robot-jog-speed:${f.robotPath}`)?.detail).toContain('TargetSpeed');
  }, 180_000);
  it('anchors at the TCP and follows a real drag using the solution nearest the current joints', async () => {
    const f = await fixture(), oracle = fkOracleProvider(f.chain);
    oracle.teach(INITIAL); oracle.teach(MOVED, MOVED.map(v => v + 140));
    const solve = oracle.solveCobot!;
    ikSolverRegistry.register({ ...oracle, solveCobot: (...args) => solve(...args)?.slice().reverse() ?? null });
    expect((await f.jog(true)).ok).toBe(true);
    const tcp = new Vector3().setFromMatrixPosition(currentRobotToolWorld(f.robot)!);
    expect(f.root().position.distanceTo(tcp)).toBeLessThan(1e-8);
    f.root().traverse(node => expect(node.layers.isEnabled(HIGHLIGHT_OVERLAY_LAYER)).toBe(true));
    expect(robotJogOf(f.robot)!.target.parent).toBeNull();
    const move = gesture(f, new Vector3().setFromMatrixPosition(f.movedWorld));
    expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(INITIAL);
    stepRobotManualMotions(.01); move.end(); updateRobotJogs();
    expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(MOVED);
    const actual = new Vector3().setFromMatrixPosition(currentRobotToolWorld(f.robot)!);
    expect(actual.distanceTo(new Vector3().setFromMatrixPosition(f.movedWorld))).toBeLessThan(1e-7);
    expect(f.root().position.distanceTo(actual)).toBeLessThan(1e-7);
  }, 180_000);
  it.each(['world', 'tool'] as const)('uses %s axes for a real axis gesture', async frame => {
    const f = await fixture(); expect((await f.jog(true, frame)).ok).toBe(true);
    const session = robotJogOf(f.robot)!, start = session.target.position.clone(), q = session.target.quaternion.clone();
    expect(f.root().quaternion.angleTo(frame === 'world' ? new Quaternion() : q)).toBeLessThan(1e-8);
    const axis = new Vector3(1, 0, 0); if (frame === 'tool') axis.applyQuaternion(q);
    const move = gesture(f, start.clone().addScaledVector(axis, .04), 'x');
    const delta = session.target.position.clone().sub(start);
    expect(delta.length()).toBeGreaterThan(.01); expect(delta.clone().normalize().dot(axis)).toBeGreaterThan(.999);
    move.end();
  }, 180_000);
  it('keeps an unreachable pose unchanged, reports its reason, and clears the finding on recovery and Stop', async () => {
    const f = await fixture(); expect((await f.jog(true)).ok).toBe(true);
    const before = f.robot.getAxisDrives().map(d => d.currentPosition), bad = f.movedWorld.clone().setPosition(99, 99, 99);
    request(f, bad); stepRobotManualMotions(.01);
    expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(before);
    expect(robotJogOf(f.robot)!.reason).toBeTruthy(); expect(getProblem(`robot-jog-unreachable:${f.robotPath}`)).toBeDefined();
    request(f, f.movedWorld); stepRobotManualMotions(.01);
    expect(robotJogOf(f.robot)!.reason).toBeUndefined(); expect(getProblem(`robot-jog-unreachable:${f.robotPath}`)).toBeUndefined();
    request(f, bad); stepRobotManualMotions(.01); await f.jog(false);
    expect(getProblem(`robot-jog-unreachable:${f.robotPath}`)).toBeUndefined();
  }, 180_000);
  it('writes no op, history step, macro line or IKTarget/IKPath field', async () => {
    const f = await fixture(), doc = f.store.document, recorder = new MacroRecorder(), book = macroBookOf(doc);
    const fields = JSON.stringify([f.path.node.userData.realvirtual, f.target.node.userData.realvirtual, f.robot.node.userData.realvirtual]);
    recorder.start(doc, book, 'Jog', { id: 'jog-doc', name: 'Jog' });
    const result = await runCommandStep({ command: 'ik.robot.jog', args: { robotPath: f.robotPath, on: true, stepMm: 10, stepDeg: 5, speedPercent: 25 }, viewer: f.viewer,
      registry: commandRegistry, recorder, doc });
    expect(result.result.ok).toBe(true); expect(result.recorded).toBe(false);
    const drag = gesture(f, new Vector3().setFromMatrixPosition(f.movedWorld)); stepRobotManualMotions(.01); drag.end();
    const reset = await runCommandStep({ command: 'ik.robot.jog', args: { robotPath: f.robotPath, on: true, speedPercent: null }, viewer: f.viewer,
      registry: commandRegistry, recorder, doc });
    expect(reset.result.ok).toBe(true); expect(reset.recorded).toBe(false);
    await f.jog(false); recorder.stop();
    expect(doc.opCount).toBe(0); expect(doc.canUndo()).toBe(false); expect(book.macros.get('Jog')!.steps).toHaveLength(0);
    expect(JSON.stringify([f.path.node.userData.realvirtual, f.target.node.userData.realvirtual, f.robot.node.userData.realvirtual])).toBe(fields);
    expect(f.target.AxisPos).toEqual(INITIAL);
  }, 180_000);
  it('hides the point gizmo, blocks point writes, then hands the editor back after Jog', async () => {
    const f = await fixture(), plugin = new IKTargetEditPlugin(); plugin.init(f.viewer); disposers.push(() => plugin.dispose());
    f.viewer.selectionManager.select(f.nodePath);
    const editor = plugin as unknown as { gizmo: { visible: boolean } | null; candidates: unknown[];
      activate(c: unknown): void; applyAngles(c: unknown, a: number[]): boolean };
    editor.activate(editor.candidates[0]); expect(editor.gizmo?.visible).toBe(true);
    expect((await f.jog(true)).ok).toBe(true); expect(editor.gizmo?.visible).toBe(false);
    const before = f.robot.getAxisDrives().map(d => d.currentPosition);
    expect(editor.applyAngles(editor.candidates[0], MOVED)).toBe(false);
    expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(before);
    await f.jog(false); f.viewer.getPlugin('robot-motion-runtime')!.onBeforeFrame!(0, 0); plugin.onRender();
    editor.activate(editor.candidates[0]); expect(editor.gizmo?.visible).toBe(true);
  }, 180_000);
  it('leaves Escape to editable targets and already prevented events, then stops on an unhandled Escape', async () => {
    const f = await fixture(); expect((await f.jog(true)).ok).toBe(true);
    const session = robotJogOf(f.robot);
    const input = document.createElement('input'), textarea = document.createElement('textarea');
    const editable = document.createElement('div'), nested = document.createElement('span');
    editable.contentEditable = 'true'; editable.appendChild(nested);
    document.body.append(input, textarea, editable);
    try {
      for (const target of [input, textarea, editable, nested]) {
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false); expect(robotJogOf(f.robot)).toBe(session);
      }
      const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      prevented.preventDefault(); window.dispatchEvent(prevented); expect(robotJogOf(f.robot)).toBe(session);
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      window.dispatchEvent(escape); expect(escape.defaultPrevented).toBe(true); expect(robotJogOf(f.robot)).toBeNull();
    } finally { input.remove(); textarea.remove(); editable.remove(); }
  }, 180_000);
  it.each(['escape', 'path', 'model', 'reset'] as const)('ends synchronously on %s and releases the overlay and axes', async end => {
    const f = await fixture(); expect((await f.jog(true)).ok).toBe(true);
    const root = f.root(); request(f, f.movedWorld);
    if (end === 'escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    if (end === 'path') {
      expect(commandRegistry.enabled('ik.path.run', { pathPath: f.registry.getPathForNode(f.path.node)! }, f.viewer)).toBe(true);
      f.path.startPath(); expect(f.path.PathIsActive).toBe(true);
    }
    if (end === 'model') f.viewer.clearModel();
    if (end === 'reset') f.viewer.emit('simulation-reset');
    expect(robotJogOf(f.robot)).toBeNull(); expect(root.parent).toBeNull();
    expect(f.robot.getAxisDrives().every(d => axisOwner(d) === null)).toBe(true);
  }, 180_000);
  it('refuses goTo to a point while Jog owns the axes, with the same UI and MCP reason', async () => {
    const f = await fixture(); expect((await f.jog(true)).ok).toBe(true);
    const session = robotJogOf(f.robot), drives = f.robot.getAxisDrives();
    const before = drives.map(d => [d.currentPosition, axisOwner(d), d.positionOverwrite]);
    const args = { robotPath: f.robotPath, targetPath: f.registry.getPathForNode(f.target.node)! };
    const enabled = commandRegistry.enabled('ik.robot.goTo', args, f.viewer);
    expect(enabled).toEqual({ reason: expect.stringContaining('Jog') });
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await commandRegistry.execute('ik.robot.goTo', args, { viewer: f.viewer, origin }))
        .toMatchObject({ ok: false, reason: enabled !== true ? enabled.reason : '' });
    }
    expect(robotJogOf(f.robot)).toBe(session); expect(f.path.PathIsActive).toBe(false);
    expect(drives.map(d => [d.currentPosition, axisOwner(d), d.positionOverwrite])).toEqual(before);
    expect(f.store.document.opCount).toBe(0);
  }, 180_000);
  it('runs its selected path by synchronously yielding the point editor claim', async () => {
    const f = await fixture(), plugin = new IKTargetEditPlugin(); plugin.init(f.viewer); disposers.push(() => plugin.dispose());
    const pathPath = f.registry.getPathForNode(f.path.node)!;
    f.viewer.selectionManager.select(pathPath);
    const owner = editorOwnerOf(f.robot), drives = f.robot.getAxisDrives();
    expect(owner).toBeDefined(); expect(drives.every(d => axisOwner(d) === owner)).toBe(true);
    f.target.AxisPos = [...MOVED];
    drives.forEach(d => { d.TargetSpeed = 20; });
    const args = { robotPath: f.robotPath, pathPath };
    expect(commandRegistry.enabled('ik.path.run', args, f.viewer)).toBe(true);
    const result = commandRegistry.execute('ik.path.run', args, { viewer: f.viewer, origin: 'ui' });
    try {
      await expect.poll(() => f.path.PathIsActive).toBe(true);
      expect(drives.every(d => axisOwner(d) !== owner)).toBe(true);
      expect(robotJogOf(f.robot)).toBeNull(); expect(f.store.document.opCount).toBe(0);
    } finally {
      await commandRegistry.execute('ik.robot.stop', { robotPath: f.robotPath }, { viewer: f.viewer, origin: 'ui' });
      expect((await result).ok).toBe(true);
    }
  }, 180_000);
  it('refuses Run under a real foreign axis claim with the same UI and MCP reason', async () => {
    const f = await fixture(), drives = f.robot.getAxisDrives(), owner = { name: 'External controller' };
    claimAxes(drives, owner);
    const before = drives.map(d => [d.currentPosition, axisOwner(d), d.positionOverwrite]);
    const args = { robotPath: f.robotPath, pathPath: f.registry.getPathForNode(f.path.node)! };
    const enabled = commandRegistry.enabled('ik.path.run', args, f.viewer);
    expect(enabled).toEqual({ reason: expect.stringContaining('External controller') });
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await commandRegistry.execute('ik.path.run', args, { viewer: f.viewer, origin }))
        .toMatchObject({ ok: false, reason: enabled !== true ? enabled.reason : '' });
    }
    expect(f.path.PathIsActive).toBe(false); expect(robotJogOf(f.robot)).toBeNull();
    expect(drives.map(d => [d.currentPosition, axisOwner(d), d.positionOverwrite])).toEqual(before);
    expect(f.store.document.opCount).toBe(0);
  }, 180_000);
  it.each(['live', 'forced', 'group'] as const)('ends before a queued pose tick when %s takes ownership', async owner => {
    const f = await fixture(); f.robot.getAxisDrives().forEach(d => { d.TargetSpeed = 20; });
    expect((await commandRegistry.execute('ik.robot.jog', { robotPath: f.robotPath, on: true, speedPercent: 50 }, { viewer: f.viewer, origin: 'ui' })).ok).toBe(true);
    request(f, f.movedWorld); stepRobotManualMotions(.01); updateRobotJogs();
    const before = f.robot.getAxisDrives().map(d => d.currentPosition);
    if (owner === 'group') { const old = robotTools.group; robotTools.group = { ownerOf: () => ({ runtimeKey: 'Cell.Group' }) }; disposers.push(() => { robotTools.group = old; }); }
    else {
      const slot = makeSlotId('project', f.registry.getPathForNode(f.robot.getAxisDrives()[0].node)!, 'Drive_FollowPosition', 'Position');
      claimBound(slot); if (owner === 'forced') claimForced(slot);
    }
    stepRobotManualMotions(.01);
    expect(robotJogOf(f.robot)).toBeNull(); expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(before);
    expect(f.robot.getAxisDrives().every(d => !d.positionOverwrite && axisOwner(d) === null)).toBe(true);
  }, 180_000);
  it('holds the rail at its current value and requests Fixed solves throughout the gesture', async () => {
    const f = await fixture(true); expect((await f.jog(true)).ok).toBe(true); f.requests.length = 0;
    const move = gesture(f, new Vector3().setFromMatrixPosition(f.movedWorld));
    stepRobotManualMotions(.01); move.end(); stepRobotManualMotions(.01);
    expect(f.rail.currentPosition).toBe(500); expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(MOVED);
    expect(f.requests.length).toBeGreaterThan(0); expect(f.requests.every(r => r.mode === 'Fixed' && r.valueMm === 500)).toBe(true);
    expect(f.target.ExternalAxisMode).toBe('Fixed'); expect(f.target.ExternalAxisPos).toBe(500);
  }, 180_000);
  it('toggles Jog and its frame through menu commands in a transient document, with the asset-editor refusal', async () => {
    const f = await fixture(); pointEditorDocument.refusal = () => 'The document is not saveable';
    const menus = hoverMenuFor(f.viewer), entry = () => menus.applicable(f.ctx).find(e => e.id.endsWith(':jog'))!;
    expect(entry()).toBeDefined(); expect((await commandRegistry.execute(entry().command.id, entry().command.args(f.ctx), { viewer: f.viewer, origin: 'ui' })).ok).toBe(true);
    const end = menus.applicable(f.ctx).find(e => e.id === 'robot-jog:end')!;
    expect(end.displayState).toBe('active');
    expect(menus.applicable(f.ctx).every(e => e.id.startsWith('robot-jog:'))).toBe(true);
    expect(menus.applicable(f.ctx).some(e => e.id.endsWith(':run'))).toBe(false);
    expect(menus.applicable(f.ctx).some(e => e.id.endsWith(':stop'))).toBe(false);
    const frame = menus.applicable(f.ctx).find(e => e.id === 'robot-jog:frame')!;
    expect(frame.label).toBe('Jog frame'); expect(frame.valueLabel!(f.ctx)).toBe('World');
    expect((await commandRegistry.execute(frame.command.id, frame.command.args(f.ctx), { viewer: f.viewer, origin: 'ui' })).ok).toBe(true);
    expect(robotJogOf(f.robot)!.frame).toBe('tool');
    expect(menus.applicable(f.ctx).find(e => e.id === 'robot-jog:frame')!.valueLabel!(f.ctx)).toBe('Tool');
    await commandRegistry.execute(end.command.id, end.command.args(f.ctx), { viewer: f.viewer, origin: 'ui' });
    expect(robotJogOf(f.robot)).toBeNull();
    expect(entry()).toBeDefined(); expect(menus.effectiveContext()).toBeNull();
    setActiveEditTarget({ available: true, persistsTo: 'asset' } as EditTarget);
    const enabled = commandRegistry.enabled('ik.robot.jog', { robotPath: f.robotPath, on: true }, f.viewer);
    expect(enabled !== true && enabled.reason).toBe('Start the test run to move the robot');
  }, 180_000);
});
