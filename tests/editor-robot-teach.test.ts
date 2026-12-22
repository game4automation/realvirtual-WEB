// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// plan-2527: the point editor gizmo is a development feature (gate robot.pointGizmo); this
// test drives it, so the gate is released here as in the other point-gizmo tests.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import { editorRobotHomeFixture } from './helpers/editor-robot-home-fixture';
import { robotPreview } from '../src/core/engine/rv-robot-preview-port';
import { authoringRailFixture, INITIAL, MOVED } from './helpers/external-axis-authoring-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { referenceNode, dataUrlOf } from './helpers/nested-placement-fixture';
import { group } from './fixtures/bake-fixture';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { robotHoverWorld } from './helpers/robot-hover-world';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { MacroRecorder, macroBookOf, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { robotPointDocumentRefusal } from '../src/features/robot-quick-program.body';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { currentRobotToolWorld } from '../src/core/engine/rv-robot-tool-pose';
import { persistPointPose } from '../src/core/hmi/robot-point-editor-persistence';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import type { EditorProbe } from './helpers/robot-point-editor-rig';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { applyLocalPose } from '../src/core/engine/rv-node-transform';
import { solveExternalEdit } from '../src/core/hmi/rv-ik-target-edit-external';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import { robotActivePaths } from '../src/core/engine/rv-robot-active-path';
import { Vector3, Quaternion } from 'three';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';

const cleanup: Array<() => void> = [];
afterEach(() => {
  robotPreview.current = undefined; macroRecorder.stop(); ikEditStore.clear(); setActiveAssetContext(null);
  setActiveEditTarget(null); cleanup.splice(0).reverse().forEach(off => off());
  setSceneStore(null as unknown as SceneStore); releaseAllAxes();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});
async function fixture(withRail = false) {
  const f = await authoringRailFixture(withRail, 'Auto'); cleanup.push(f.boot.h.dispose);
  const store = new SceneStore(f.viewer); setSceneStore(store); cleanup.push(() => store.dispose());
  for (const d of createIkCommandDescriptors()) cleanup.push(commandRegistry.register(d));
  await f.viewer.features.ensure('robot-quick-program', 'command:ik.robot.teach');
  await commandRegistry.preload(['ik.robot.teach', 'ik.target.add', 'ik.target.insert', 'ik.target.remove']);
  const doc = scratchAssetDocument(f.viewer, 'Teach'); cleanup.push(() => doc.dispose());
  const edit: EditTarget = { available: true, persistsTo: 'asset', assetDocument: doc,
    setField() {}, unsetField() {}, withTransaction: doc.withTransaction.bind(doc) };
  setActiveEditTarget(edit);
  setActiveAssetContext({ viewer: f.viewer, doc });
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as ProjectBackend);
  vi.spyOn(pointEditorDocument, 'refusal').mockImplementation(robotPointDocumentRefusal);
  return { ...f, doc, store, robotPath: f.registry.getPathForNode(f.robot.node)!, pathPath: f.registry.getPathForNode(f.path.node)! };
}

describe('robot authoring uses the editor document', () => {
  it.each(['read-only', 'save-lock', 'test-run-lock'].flatMap(kind => [true, false].map(loaded => [kind, loaded] as const)))(
    '%s preserves the original point-delete refusal in UI and MCP (feature loaded: %s)', async (kind, loaded) => {
      const f = await fixture(), args = { targetPath: f.nodePath, pathPath: f.pathPath };
      const before = JSON.stringify(f.path.node.userData.realvirtual), count = f.doc.document.opCount;
      const reason = kind === 'read-only' ? 'The open project is read-only.'
        : kind === 'save-lock' ? 'The document is locked' : 'Stop the test run to teach';
      if (kind === 'read-only') vi.mocked(getProjectStore().getBackend).mockReturnValue({ kind: 'folder', writable: false } as ProjectBackend);
      else {
        const lock = f.doc.tryLock(kind === 'save-lock' ? 'save' : 'test-run')!;
        cleanup.push(() => f.doc.unlock(lock));
      }
      const provider = robotTools.current;
      cleanup.push(() => { robotTools.current = provider; });
      const tools = new McpRobotTools(() => f.viewer, { registerCommands: false });
      robotTools.current = loaded ? provider : undefined;
      vi.mocked(pointEditorDocument.refusal).mockImplementation(loaded
        ? robotPointDocumentRefusal : () => 'The document is not saveable');
      expect(robotPointDocumentRefusal()).toBe(reason);
      for (const force of [false, true]) {
        expect(commandRegistry.enabled('ik.target.remove', { ...args, force }, f.viewer)).toEqual({ reason });
        for (const origin of ['ui', 'mcp'] as const) expect(await commandRegistry.execute('ik.target.remove', { ...args, force }, { viewer: f.viewer, origin }))
          .toMatchObject({ ok: false, reason });
        expect(JSON.parse(await tools.removeTarget(args.targetPath, args.pathPath, undefined, false, force)))
          .toMatchObject({ error: reason });
      }
      expect(f.registry.getNode(f.nodePath)).toBe(f.target.node);
      expect(JSON.stringify(f.path.node.userData.realvirtual)).toBe(before); expect(f.doc.document.opCount).toBe(count);
    }, 180_000);

  it.each(['ui', 'mcp'] as const)('gates a shared asset point for %s and force deletes atomically in asset history', async origin => {
    const f = await fixture();
    expect(await commandRegistry.execute('ik.path.create', { robotPath: f.robotPath, name: 'Program2' },
      { viewer: f.viewer, origin })).toMatchObject({ ok: true });
    const other = f.robot.getPaths().find(path => path.node.name === 'Program2')!;
    const targetPath = f.registry.getPathForNode(f.target.node)!, otherPath = f.registry.getPathForNode(other.node)!;
    const address = f.registry.getAddressForNode(f.target.node)!;
    const ref = { type: 'ComponentReference', componentType: 'IKTarget', address };
    await f.doc.setFieldAwaited(otherPath, 'IKPath', 'Path', [ref, ref], []);
    const before = f.doc.document.opCount, args = { targetPath, pathPath: f.pathPath };
    const enabled = commandRegistry.enabled('ik.target.remove', args, f.viewer);
    if (enabled === true) throw new Error('Expected the shared asset point delete gate');
    expect(enabled).toMatchObject({ reason: expect.stringContaining("path 'Program2'") });
    expect(await commandRegistry.execute('ik.target.remove', args, { viewer: f.viewer, origin }))
      .toMatchObject({ ok: false, ...enabled });
    expect(f.doc.document.opCount).toBe(before);

    // A failure after consumer cleanup must roll that cleanup back in the same transaction.
    const failure = vi.spyOn(f.doc, 'deleteNode').mockImplementationOnce(() => { throw new Error('Delete failed'); });
    expect(await commandRegistry.execute('ik.target.remove', { ...args, force: true }, { viewer: f.viewer, origin }))
      .toMatchObject({ ok: false, reason: expect.stringContaining('Delete failed') });
    failure.mockRestore();
    expect(f.registry.getNode(targetPath)).toBe(f.target.node);
    expect(f.path.targets).toHaveLength(1); expect(other.targets).toHaveLength(2);
    expect(f.doc.document.opCount).toBe(before);

    expect(await commandRegistry.execute('ik.target.remove', { ...args, force: true }, { viewer: f.viewer, origin }))
      .toMatchObject({ ok: true, value: { nodeDeleted: true, persistence: 'asset' } });
    expect(f.registry.getNode(targetPath)).toBeNull();
    expect(f.path.targets).toEqual([]); expect(other.targets).toEqual([]);
    expect(f.doc.document.opCount).toBe(before + 1); expect(f.store.document.opCount).toBe(0);
    await f.doc.undo();
    const restored = f.registry.getNode(targetPath)!;
    expect(f.registry.getAddressForNode(restored)).toBe(address);
    expect(f.path.targets.map(target => target.node)).toEqual([restored]);
    expect(other.targets.map(target => target.node)).toEqual([restored, restored]);
    for (const path of [f.path, other]) for (const stored of path.node.userData.realvirtual.IKPath.Path) {
      expect(stored).toEqual(ref); expect(stored).not.toHaveProperty('path');
    }
    await f.doc.redo(); expect(f.registry.getNode(targetPath)).toBeNull();
    expect(other.targets).toEqual([]); expect(f.store.document.opCount).toBe(0);
  }, 180_000);

  it('deletes an owned asset point subtree without treating its internal path as an external consumer', async () => {
    const f = await fixture(), targetPath = f.registry.getPathForNode(f.target.node)!;
    const address = f.registry.getAddressForNode(f.target.node)!;
    const nestedPath = await f.doc.createEmptyNode(targetPath, 'NestedProgram');
    f.doc.addComponent(nestedPath, 'IKPath', {
      RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: f.registry.getAddressForNode(f.robot.node)! },
      Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address }],
    });
    await f.doc.whenIdle();
    const before = f.doc.document.opCount;
    const result = await commandRegistry.execute('ik.target.remove', { targetPath, pathPath: f.pathPath },
      { viewer: f.viewer, origin: 'ui' });
    expect(result).toMatchObject({ ok: true, value: { nodeDeleted: true, persistence: 'asset' } });
    expect(f.registry.getNode(targetPath)).toBeNull(); expect(f.registry.getNode(nestedPath)).toBeNull();
    expect(f.doc.document.opCount).toBe(before + 1); expect(f.store.document.opCount).toBe(0);
    await f.doc.undo();
    expect(f.registry.getAddressForNode(f.registry.getNode(targetPath)!)).toBe(address);
    expect(f.registry.getByPath<RVIKPath>('IKPath', nestedPath)!.targets[0].node).toBe(f.registry.getNode(targetPath));
    expect(f.path.targets[0].node).toBe(f.registry.getNode(targetPath));
  }, 180_000);

  it('teaches the preview pose with asset ops, one undo step and one frozen macro line', async () => {
    const f = await fixture(), home = f.robot.getAxisDrives().map(d => d.currentPosition);
    robotPreview.current = { available: robot => robot === f.robot, jog: () => undefined, goTo: () => undefined, stop() {},
      reset: () => { applyAnglesToDrives(f.robot, home); } };
    applyAnglesToDrives(f.robot, MOVED);
    const world = currentRobotToolWorld(f.robot)!.toArray();
    const recorder = new MacroRecorder(), book = macroBookOf(f.doc.document);
    recorder.start(f.doc.document, book, 'Teach', { id: f.doc.id, name: f.doc.name });
    const result = await runCommandStep({ command: 'ik.robot.teach',
      args: { robotPath: f.robotPath, createPath: true }, viewer: f.viewer,
      registry: commandRegistry, recorder, doc: f.doc.document });
    recorder.stop(); expect(result.result.ok, JSON.stringify(result.result)).toBe(true);
    expect(book.macros.get('Teach')!.steps).toHaveLength(1);
    expect(book.macros.get('Teach')!.steps[0]).toMatchObject({ command: 'ik.robot.teach', args: { pose: { axisPos: MOVED } } });
    const value = result.result.ok && result.result.value as { pathPath: string; targetPath: string };
    if (!value) throw new Error('Teach failed');
    const path = f.registry.getByPath<RVIKPath>('IKPath', value.pathPath)!;
    const target = path.targets[0], address = f.registry.getAddressForNode(target.node);
    expect(target.AxisPos).toEqual(MOVED);
    expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(home);
    target.node.matrixWorld.toArray().forEach((v, i) => expect(v).toBeCloseTo(world[i], 6));
    expect(path.node.userData.realvirtual.IKPath.Path).toEqual([{ type: 'ComponentReference', componentType: 'IKTarget', address }]);
    expect(f.doc.document.opCount).toBe(1);
    expect(f.doc.document.ops[0]).toMatchObject({ kind: 'composite', ops: [
      { kind: 'createNode' }, { kind: 'addComponent', componentType: 'IKPath' },
      { kind: 'createNode' }, { kind: 'addComponent', componentType: 'IKTarget' }, { kind: 'setField' },
    ] });
    expect(f.store.document.opCount).toBe(0);
    await f.doc.undo(); expect(f.registry.getNode(value.pathPath)).toBeNull();
    await f.doc.redo(); expect(f.registry.getAddressForNode(f.registry.getNode(value.targetPath)!)).toBe(address);
  }, 180_000);

  it('creates a bound IKPath in the asset as one command, undo step and macro line', async () => {
    const f = await fixture(), recorder = new MacroRecorder(), book = macroBookOf(f.doc.document);
    recorder.start(f.doc.document, book, 'Create program', { id: f.doc.id, name: f.doc.name });
    const result = await runCommandStep({ command: 'ik.path.create', args: { robotPath: f.robotPath, name: 'AssetProgram' },
      viewer: f.viewer, registry: commandRegistry, recorder, doc: f.doc.document });
    recorder.stop(); expect(result.result.ok, JSON.stringify(result.result)).toBe(true);
    const path = f.robot.getPaths().find(p => p.node.name === 'AssetProgram')!;
    expect(path.robot).toBe(f.robot);
    expect(path.node.userData.realvirtual.IKPath.RobotIK).toEqual({ type: 'ComponentReference', componentType: 'RobotIK', address: f.registry.getAddressForNode(f.robot.node) });
    expect(book.macros.get('Create program')!.steps).toHaveLength(1);
    expect(f.doc.document.opCount).toBe(1); expect(f.store.document.opCount).toBe(0);
    const address = f.registry.getAddressForNode(path.node);
    await f.doc.undo(); expect(f.robot.getPaths().some(p => p.node.name === 'AssetProgram')).toBe(false);
    await f.doc.redo(); expect(f.registry.getAddressForNode(f.robot.getPaths().find(p => p.node.name === 'AssetProgram')!.node)).toBe(address);
  }, 180_000);

  it('saves a taught preview target while reload restores the independently authored home pose', async () => {
    const f = await editorRobotHomeFixture(); cleanup.push(f.h.dispose);
    const doc = scratchAssetDocument(f.viewer, 'Home teach'); cleanup.push(() => doc.dispose());
    setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
      setField() {}, unsetField() {}, withTransaction: doc.withTransaction.bind(doc) });
    setActiveAssetContext({ viewer: f.viewer, doc });
    await f.viewer.features.ensure('robot-quick-program', 'command:ik.robot.teach');
    vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
    const starts = f.robot.getAxisDrives().map(d => d.StartPosition);
    applyAnglesToDrives(f.robot, MOVED);
    const result = await commandRegistry.execute('ik.robot.teach', { robotPath: f.viewer.registry!.getPathForNode(f.robot.node)! }, { viewer: f.viewer, origin: 'ui' });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(f.robot.getAxisDrives().map(d => d.StartPosition)).toEqual(starts);
    const bytes = await exportAssetGlb(f.root, f.root.name, undefined, undefined, { registry: f.viewer.registry });
    setActiveAssetContext(null); setActiveEditTarget(null);
    await f.verify(bytes);
    const targets = f.viewer.registry!.getAll<import('../src/core/engine/rv-ik-target').RVIKTarget>('IKTarget');
    expect(targets).toHaveLength(2); expect(targets.some(t => t.instance.AxisPos.every((v, i) => v === MOVED[i]))).toBe(true);
  }, 180_000);

  it('rolls back the new program when component creation fails', async () => {
    const f = await fixture(), add = f.doc.addComponent.bind(f.doc);
    vi.spyOn(f.doc, 'addComponent').mockImplementation((path, type, fields) => {
      if (type === 'IKTarget') throw new Error('Injected target failure');
      return add(path, type, fields);
    });
    const before = f.registry.getAll('IKPath').length;
    expect(await commandRegistry.execute('ik.robot.teach', { robotPath: f.robotPath, createPath: true }, { viewer: f.viewer, origin: 'ui' })).toMatchObject({ ok: false });
    expect(f.registry.getAll('IKPath')).toHaveLength(before);
    expect(f.doc.document.opCount).toBe(0); expect(f.store.document.opCount).toBe(0);
  }, 180_000);

  it.each([false, true])('persists a point gesture, including its rail, in asset history and GLB (rail: %s)', async withRail => {
    const f = await fixture(withRail), node = f.target.node;
    const prevPos = node.position.toArray(), prevQuat = node.quaternion.toArray();
    const c: IKEditCandidate = { kind: 'ik-target', node, target: f.target, robot: f.robot, ikPath: f.path, params: f.robot.getOpwParams(), drives: f.robot.getAxisDrives() };
    const position = new Vector3(), rotation = new Quaternion(), scale = new Vector3();
    f.movedWorld.decompose(position, rotation, scale);
    applyLocalPose(node, position.toArray(), rotation.toArray());
    if (withRail) expect(solveExternalEdit(c, MOVED)?.externalAxisMm).toBe(900);
    persistPointPose(c, f.nodePath, prevPos, prevQuat, MOVED, () => [c], () => true, () => { throw new Error('Refused'); }, f.viewer);
    await whenDocumentSettled(f.doc);
    expect(f.doc.document.opCount).toBe(1); expect(f.store.document.opCount).toBe(0);
    await f.doc.undo(); expect(node.position.toArray()).toEqual(prevPos);
    expect(f.target.AxisPos).toEqual(INITIAL);
    if (withRail) expect(f.target.ExternalAxisPos).toBe(500);
    await f.doc.redo(); expect(f.target.AxisPos).toEqual(MOVED);
    if (withRail) expect(f.target.ExternalAxisPos).toBe(900);
    const savedPosition = node.position.toArray(), rail = f.target.ExternalAxisPos;
    const bytes = await exportAssetGlb(f.viewer.currentModelRoot!, f.viewer.currentModelRoot!.name);
    setActiveAssetContext(null); setActiveEditTarget(null);
    await f.viewer.loadModel('teach-reload.glb', { data: bytes, preserveHierarchy: true }); await f.viewer.whenSceneReady();
    const reloaded = f.viewer.registry!.getByPath<RVIKPath>('IKPath', f.pathPath)!.targets[0];
    reloaded.node.position.toArray().forEach((v, i) => expect(v).toBeCloseTo(savedPosition[i], 6));
    expect(reloaded.AxisPos).toEqual(MOVED);
    expect(reloaded.ExternalAxisPos).toBe(rail); expect(f.store.document.opCount).toBe(0);
  }, 180_000);

  it('inserts and deletes through popover commands, with asset history and one macro line each', async () => {
    const f = await fixture(), plugin = new IKTargetEditPlugin(); f.viewer.use(plugin);
    const probe = plugin as unknown as EditorProbe;
    f.viewer.selectionManager.select(f.nodePath);
    probe.activate(probe.candidates.find(c => c.target === f.target)!);
    macroRecorder.start(f.doc.document, macroBookOf(f.doc.document), 'Insert', { id: f.doc.id, name: f.doc.name });
    ikEditStore.getController()!.addPoint('after');
    await expect.poll(() => f.doc.document.opCount).toBe(1);
    const book = macroBookOf(f.doc.document);
    await expect.poll(() => book.macros.get('Insert')?.steps.length ?? 0).toBe(1);
    macroRecorder.stop();
    expect(book.macros.get('Insert')!.steps).toHaveLength(1);
    expect(book.macros.get('Insert')!.steps[0]).toMatchObject({ command: 'ik.target.insert', args: { index: 1 } });
    expect(f.path.targets).toHaveLength(2);
    const inserted = f.path.targets[1], targetPath = f.registry.getPathForNode(inserted.node)!;
    const address = f.registry.getAddressForNode(inserted.node);
    expect(f.path.node.userData.realvirtual.IKPath.Path[1]).toHaveProperty('address', address);
    expect(f.path.node.userData.realvirtual.IKPath.Path[1]).not.toHaveProperty('path');
    await f.doc.undo(); expect(f.path.targets).toHaveLength(1);
    await f.doc.redo(); expect(f.path.targets).toHaveLength(2);
    f.viewer.selectionManager.select(targetPath);
    probe.activate(probe.candidates.find(c => c.node === f.registry.getNode(targetPath))!);
    macroRecorder.start(f.doc.document, book, 'Delete', { id: f.doc.id, name: f.doc.name });
    ikEditStore.getController()!.deleteTarget();
    await expect.poll(() => f.doc.document.opCount).toBe(2);
    await expect.poll(() => book.macros.get('Delete')?.steps.length ?? 0).toBe(1);
    macroRecorder.stop();
    expect(book.macros.get('Delete')!.steps).toHaveLength(1);
    expect(book.macros.get('Delete')!.steps[0]).toMatchObject({ command: 'ik.target.remove', args: { targetPath: address } });
    expect(f.registry.getNode(targetPath)).toBeNull();
    await f.doc.undo(); expect(f.registry.getAddressForNode(f.registry.getNode(targetPath)!)).toBe(address);
    await f.doc.redo(); expect(f.registry.getNode(targetPath)).toBeNull();
    const bytes = await exportAssetGlb(f.viewer.currentModelRoot!, f.viewer.currentModelRoot!.name);
    setActiveAssetContext(null); setActiveEditTarget(null);
    await f.viewer.loadModel('popover-reload.glb', { data: bytes, preserveHierarchy: true }); await f.viewer.whenSceneReady();
    expect(f.viewer.registry!.getByPath<RVIKPath>('IKPath', f.pathPath)!.targets).toHaveLength(1);
    expect(f.store.document.opCount).toBe(0);
  }, 180_000);

  it.each(['drag', 'numeric', 'configuration', 'field', 'insert', 'delete'] as const)(
    'refuses %s before any optimistic mutation while locked, and allows editing immediately after stop', async kind => {
      const f = await fixture(), plugin = new IKTargetEditPlugin(); f.viewer.use(plugin);
      const probe = plugin as unknown as EditorProbe;
      f.viewer.selectionManager.select(f.nodePath);
      const candidate = probe.candidates.find(c => c.target === f.target)!; probe.activate(candidate);
      const controller = ikEditStore.getController()!;
      const before = { position: f.target.node.position.toArray(), quaternion: f.target.node.quaternion.toArray(),
        axis: [...f.target.AxisPos], fields: JSON.stringify(f.target.node.userData.realvirtual),
        joints: f.robot.getAxisDrives().map(d => d.currentPosition) };
      expect(robotPointDocumentRefusal()).toBeUndefined(); // Warm the cached decision.
      const lock = f.doc.tryLock('test-run')!;
      const testRuntime = vi.spyOn(f.viewer.runtime, 'isEditorTestActive', 'get').mockReturnValue(true);
      if (kind === 'drag') {
        // plan-2516: the drag lives on the shared TransformGizmo the plugin hosts.
        const pg = (plugin as unknown as { gizmo: { gizmo: unknown } | null }).gizmo;
        expect(pg, 'activation created the point gizmo').toBeTruthy();
        const g = pg!.gizmo as { beginDrag(e: PointerEvent, h: 'center'): void; _onPointerMove(e: PointerEvent): void; _onPointerUp(e: PointerEvent): void };
        const ev = (type: string, x: number) => new PointerEvent(type, { pointerId: 3, button: 0, clientX: x, clientY: 200, bubbles: true });
        g.beginDrag(ev('pointerdown', 200), 'center'); g._onPointerMove(ev('pointermove', 260)); g._onPointerUp(ev('pointerup', 260));
        expect(probe.mayEdit(candidate)).toBe(false);
      }
      if (kind === 'numeric') controller.setPose('x', 123);
      if (kind === 'configuration') controller.cycleSolution(1);
      if (kind === 'field') controller.setProp('waitForSeconds', 7);
      if (kind === 'insert') controller.addPoint('after');
      if (kind === 'delete') controller.deleteTarget();
      await whenDocumentSettled(f.doc);
      expect(ikEditStore.getSnapshot()?.blockedReason).toBe('Stop the test run to teach');
      expect({ position: f.target.node.position.toArray(), quaternion: f.target.node.quaternion.toArray(),
        axis: [...f.target.AxisPos], fields: JSON.stringify(f.target.node.userData.realvirtual),
        joints: f.robot.getAxisDrives().map(d => d.currentPosition) }).toEqual(before);
      expect(f.doc.document.opCount).toBe(0); expect(f.store.document.opCount).toBe(0);
      f.doc.unlock(lock); testRuntime.mockReturnValue(false);
      expect(robotPointDocumentRefusal()).toBeUndefined(); expect(probe.mayEdit(candidate)).toBe(true);
      controller.setProp('waitForSeconds', 9); await whenDocumentSettled(f.doc);
      expect(f.target.WaitForSeconds).toBe(9); expect(f.doc.document.opCount).toBe(1);
    }, 180_000);

  it('invalidates the point document decision on lock and unlock', async () => {
    const f = await fixture();
    const before = robotPointDocumentRefusal();
    const lock = f.doc.tryLock('test-run')!;
    expect(robotPointDocumentRefusal()).toBe('Stop the test run to teach');
    f.doc.unlock(lock); expect(robotPointDocumentRefusal()).toBe(before);
    const saveLock = f.doc.tryLock('save')!; expect(robotPointDocumentRefusal()).toBe('The document is locked');
    f.doc.unlock(saveLock); expect(robotPointDocumentRefusal()).toBe(before);
  }, 180_000);

  it('teaches in the editor, saves, places that asset and continues in the project without changing its program', async () => {
    const f = await fixture();
    expect(await commandRegistry.execute('ik.robot.teach', { robotPath: f.robotPath }, { viewer: f.viewer, origin: 'ui' })).toMatchObject({ ok: true });
    const bytes = await exportAssetGlb(f.viewer.currentModelRoot!, f.viewer.currentModelRoot!.name, undefined, undefined, { registry: f.viewer.registry });
    expect(f.doc.document.opCount).toBe(1); expect(f.store.document.opCount).toBe(0);
    const project = group('Project');
    project.add(referenceNode('AuthoredRobot', 'authored', dataUrlOf(bytes), true, [0, 0, 0], 'cat:authored-robot'));
    setActiveAssetContext(null); setActiveEditTarget(null);
    await f.viewer.loadModel('taught-placement.glb', { data: await exportAssetGlb(project, project.name), selfContained: true });
    await f.viewer.whenSceneReady();
    vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
    const registry = f.viewer.registry!, robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
    const original = robot.getPaths()[0], raw = JSON.stringify(original.node.userData.realvirtual);
    expect(original.targets).toHaveLength(2);
    const robotPath = registry.getPathForNode(robot.node)!, pathPath = registry.getPathForNode(original.node)!;
    // Explicitly targeting placed content is refused; implicit Teach continues
    // its active asset-owned program in a new project-owned program (R1-9).
    expect(await commandRegistry.execute('ik.robot.teach', { robotPath, pathPath }, { viewer: f.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, kind: 'disabled', reason: 'Cannot add nodes inside placed content (Project/AuthoredRobot). Create it in the project instead.' });
    expect(f.store.document.opCount).toBe(0);
    robotActivePaths(registry).used(original);
    expect(robotActivePaths(registry).resolve(robot).path).toBe(original);
    const result = await commandRegistry.execute('ik.robot.teach', { robotPath }, { viewer: f.viewer, origin: 'ui' });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const added = robotActivePaths(registry).resolve(robot).path!;
    expect(added).not.toBe(original); expect(added.node.parent).toBe(f.viewer.currentModelRoot);
    expect(registry.docOccurrenceOf(added.node)).toBe(''); expect(added.targets).toHaveLength(1);
    expect(JSON.stringify(original.node.userData.realvirtual)).toBe(raw);
    expect(f.store.document.opCount).toBe(1); expect(f.doc.document.opCount).toBe(1);
    await f.store.document.undo(); expect(robot.getPaths()).toEqual([original]); expect(original.targets).toHaveLength(2);
    await f.store.document.redo(); expect(robot.getPaths()).toHaveLength(2);
  }, 180_000);

  it.each(['planner', 'nested'] as const)('continues a placed asset program beside the outermost reference (%s)', async kind => {
    const f = await robotHoverWorld(kind); cleanup.push(f.h.dispose);
    for (const d of createIkCommandDescriptors()) cleanup.push(commandRegistry.register(d));
    const store = new SceneStore(f.viewer); setSceneStore(store); cleanup.push(() => store.dispose());
    await f.viewer.features.ensure('robot-quick-program', 'command:ik.robot.teach');
    vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
    const robot = f.robots[0], original = robot.getPaths()[0], raw = JSON.stringify(original.node.userData.realvirtual);
    const result = await commandRegistry.execute('ik.robot.teach', { robotPath: f.viewer.registry!.getPathForNode(robot.node)! }, { viewer: f.viewer, origin: 'ui' });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(JSON.stringify(original.node.userData.realvirtual)).toBe(raw);
    const added = robot.getPaths().find(p => p !== original)!;
    expect(added.targets).toHaveLength(1);
    expect(f.viewer.registry!.docOccurrenceOf(added.node)).toBe('');
    expect(robotActivePaths(f.viewer.registry!).resolve(robot).path).toBe(added);
    expect(added.node.parent).toBe(f.viewer.currentModelRoot);
    const count = original.targets.length;
    expect(await commandRegistry.execute('ik.target.add', { pathPath: f.viewer.registry!.getPathForNode(original.node)! }, { viewer: f.viewer, origin: 'ui' })).toMatchObject({ ok: false });
    expect(original.targets).toHaveLength(count);
    expect(store.document.opCount).toBe(1);
  }, 180_000);
});
