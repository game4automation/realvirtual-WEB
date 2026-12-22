// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2580, browser runner (npm test -- tests/placement-override-after-carry.test.ts).
 *
 * A library robot sits in the declared socket of a rail placement (the Robotik demo,
 * minimised: library references only, no customer content). `ik.robot.setHomeJoints`
 * stores ONE field in the rail placement's override layer; after save + reopen the robot
 * must still have its six axes (the defect: the override's `RobotIK` was taken for the
 * socket's own block and the library rig was not carried). `[]` and the Inspector's
 * Revert (the same `unsetField` op) remove the override field again, with undo/redo, and
 * a socket swap A -> B reverts to B's library value (R2-3). Real loader, real scene
 * executors, real command; the save is the scene save projection (`bakeIntoGlb`).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, Scene, type Group, type Object3D } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setAssetOverrides, setAssetReference, type ComponentPatch } from '../src/core/engine/rv-asset-reference';
import { RV_CARRIED_ROOT_ID_KEY, RV_NEUTRAL_WRAPPER_KEY } from '../src/core/engine/rv-carried-root-keys';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvOp, RvSceneOp } from '../src/core/ops/rv-unified-ops';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { applyForward, applyInverse } from '../src/core/hmi/scene/rv-scene-executors';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotHomeJointsDescriptor } from '../src/core/hmi/robot-home-command';
import { clearDocumentFacts } from '../src/core/hmi/robot-point-document-gate';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { group, withComponent } from './fixtures/bake-fixture';
import { openEditorDocumentBytes, type EditorDocumentHarness } from './helpers/editor-document-harness';
import {
  bootRealLoaderViewer, dataUrlOf, referenceNode, toArrayBuffer, type Booted,
} from './helpers/nested-placement-fixture';

const COMMAND = 'ik.robot.setHomeJoints';
const RAIL_ID = 'plc-rail';
const DIRECT_ID = 'plc-robot';
const MOUNT_ID = 'nid-mount';
const MOUNT = `#${MOUNT_ID}`;
const HOME_A = [1, 1, 1, 1, 1, 1];
const HOME_B = [2, 2, 2, 2, 2, 2];
const EDIT = [-14.76, -110.8, -153.31, 0.02, 174.11, 14.77];
type Overrides = Record<string, ComponentPatch>;

let booted: Booted | null = null;
let history: RvDocument | null = null;
let commands: CommandRegistry | null = null;
const editors: EditorDocumentHarness[] = [];
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.homeJoints']);
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as unknown as ProjectBackend);
});
afterEach(() => {
  setActiveEditTarget(null);
  setActiveAssetContext(null);
  for (const editor of editors.splice(0)) editor.dispose();
  history?.dispose(); history = null;
  setSceneStore(null as unknown as SceneStore);
  booted?.h.dispose(); booted = null;
  commands = null;
  clearDocumentFacts();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
  resetProblemsForTests();
});

/** A library robot: the rig on the ASSET ROOT (carried onto the placement root). */
function libraryRobot(home: number[]): Group {
  const root = group('Robot');
  setNodeId(root, 'nid-robot-root');
  const axisIds = Array.from({ length: 6 }, (_, i) => `nid-robot-axis-${i + 1}`);
  withComponent(root, 'RobotIK', {
    WristType: 'NonSpherical', TCP: { address: '#nid-robot-tcp' }, HomeJoints: [...home],
    Axis: axisIds.map(id => ({ type: 'ComponentReference', address: `#${id}`, componentType: 'Drive' })),
  });
  let parent: Object3D = root;
  for (let i = 0; i < axisIds.length; i++) {
    const axis = withComponent(group(`A${i + 1}`), 'Drive', { Direction: i % 2 === 0 ? 'RotationY' : 'RotationZ' });
    setNodeId(axis, axisIds[i]!);
    axis.position.set(i === 2 ? 0.2 : 0, 0.1, 0);
    parent.add(axis); parent = axis;
  }
  const tcp = group('TCP'); setNodeId(tcp, 'nid-robot-tcp'); tcp.position.set(0, 0.125, 0); parent.add(tcp);
  const body = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshStandardMaterial()); body.name = 'Body'; root.add(body);
  return root;
}

/** A rail with one declared, empty socket. */
function libraryRail(): Group {
  const rail = group('Rail'); setNodeId(rail, 'nid-rail-root');
  const body = new Mesh(new BoxGeometry(1, 0.1, 0.1), new MeshStandardMaterial()); body.name = 'Beam'; rail.add(body);
  const mount = withComponent(group('Mount'), 'AssetSocket', {}); setNodeId(mount, MOUNT_ID);
  mount.position.set(0, 0.2, 0); rail.add(mount);
  return rail;
}

interface Library { robotA: string; robotB: string; rail: string }
async function library(): Promise<Library> {
  const robotUrl = async (home: number[]) => { const r = libraryRobot(home); return dataUrlOf(toArrayBuffer(await exportAssetGlb(r, r.name))); };
  return { robotA: await robotUrl(HOME_A), robotB: await robotUrl(HOME_B), rail: dataUrlOf(await objectToGlb(libraryRail())) };
}
const socketValue = (lib: Library, which: 'a' | 'b') => ({ AssetReference: { assetId: `lib-robot-${which}`, path: which === 'a' ? lib.robotA : lib.robotB } });

/** The layout: the rail with robot A in its socket, optionally a directly placed robot. */
async function layout(lib: Library, opts: { direct?: boolean } = {}): Promise<ArrayBuffer> {
  const doc = group('Layout');
  const rail = referenceNode('Rail', RAIL_ID, lib.rail, true, [0, 0, 0], 'lib-rail');
  setAssetOverrides(rail, { byAddress: { [MOUNT]: socketValue(lib, 'a') } });
  doc.add(rail);
  if (opts.direct) doc.add(referenceNode('DirectRobot', DIRECT_ID, lib.robotA, true, [2, 0, 0], 'lib-robot-a'));
  return objectToGlb(doc);
}

function viewer() { return booted!.h.viewer; }
function registry() { return viewer().registry!; }
function mount(): Object3D { return registry().getNodeByAddress(MOUNT_ID, RAIL_ID)!; }
function pathOf(node: Object3D): string { return registry().getPathForNode(node)!; }
function robotOn(node: Object3D): RVRobotIK | null { return registry().getByPath<RVRobotIK>('RobotIK', pathOf(node)) ?? null; }
function home(node: Object3D): unknown { return (node.userData.realvirtual as { RobotIK?: { HomeJoints?: unknown } }).RobotIK?.HomeJoints; }

async function load(bytes: ArrayBuffer | Uint8Array): Promise<void> {
  history?.dispose(); history = null;
  booted?.h.dispose();
  booted = await bootRealLoaderViewer();
  await viewer().loadModel('robotik-layout.glb', { data: toArrayBuffer(bytes).slice(0) });
  await viewer().whenSceneReady();
  history = new RvDocument({
    id: 'plan-2580', name: 'Robotik layout', mode: 'scene',
    executor: {
      applyForward: (op: RvOp) => applyForward(op as RvSceneOp, { viewer: viewer() }),
      applyInverse: (op: RvOp) => applyInverse(op as RvSceneOp, { viewer: viewer() }),
    },
  });
  setSceneStore({ document: history, applyOp: history.applyOp.bind(history), withTransaction: history.withTransaction.bind(history),
    isTransient: () => false, getSnapshot: () => ({ draft: true }) } as unknown as SceneStore);
  clearDocumentFacts();
  commands = new CommandRegistry();
  commands.register(robotHomeJointsDescriptor());
}

async function save(base: ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  const result = await bakeIntoGlb(toArrayBuffer(base).slice(0), materialise([...history!.ops]), makeRegistryBakeResolver(registry(), []), {
    expectedNames: registry().getGltfNodeNames(),
  });
  return result.glb;
}
function savedOverrides(bytes: ArrayBuffer | Uint8Array, id = RAIL_ID): Overrides | undefined {
  const nodes = parseGlbChunks(toArrayBuffer(bytes)).json.nodes as Array<{
    extras?: { realvirtual?: { NodeId?: string; AssetOverrides?: { byAddress: Overrides } } };
  }>;
  return nodes.find(n => n.extras?.realvirtual?.NodeId === id)?.extras?.realvirtual?.AssetOverrides?.byAddress;
}

async function setHome(node: Object3D, joints: number[]) {
  return commands!.execute(COMMAND, { robotPath: pathOf(node), joints }, { origin: 'mcp', viewer: viewer() });
}
/** The Inspector's Revert in scene mode (rv-edit-target.ts): one `unsetField` op. */
async function revertHome(node: Object3D): Promise<void> {
  await history!.applyOp({ id: `revert-${Date.now()}`, ts: 1, schemaV: 1, kind: 'unsetField',
    nodePath: pathOf(node), componentType: 'RobotIK', fieldName: 'HomeJoints', prev: structuredClone(home(node)) } as RvOp);
}
function workingRobot(node: Object3D, label: string): void {
  const robot = robotOn(node);
  expect(robot, `${label}: RobotIK runs on the socket`).not.toBeNull();
  expect(robot!.getAxisDrives(), `${label}: six axes`).toHaveLength(6);
  const rig = (node.userData.realvirtual as { RobotIK: Record<string, unknown> }).RobotIK;
  expect(rig.Axis, `${label}: library Axis kept`).toHaveLength(6);
  expect(rig.TCP, `${label}: library TCP kept`).toEqual({ address: '#nid-robot-tcp' });
  expect(getProblems().filter(p => /robot-ik-axes-unresolved/.test(p.code)), label).toEqual([]);
}

describe('plan-2580: home override on a robot in a rail socket', () => {
  beforeAll(async () => {
    // Pay the cold feature/WASM load once so each test measures only its behaviour.
    const warm = await bootRealLoaderViewer();
    try {
      const data = await layout(await library());
      await warm.h.viewer.loadModel('robotik-warmup.glb', { data });
      await warm.h.viewer.whenSceneReady();
      // The first live edit loads socket reconciliation on demand.
      await import('../src/core/engine/rv-placement-sockets');
    } finally {
      warm.h.dispose();
      resetProblemsForTests();
    }
  }, 60_000);

  it('outer home wins after an unrelated socket edit and undo in the live document', async () => {
    const lib = await library();
    const rail = libraryRail();
    const socket = rail.getObjectByName('Mount')!;
    setAssetReference(socket, socketValue(lib, 'a').AssetReference);
    setAssetOverrides(socket, { byAddress: { '#nid-robot-root': { RobotIK: { HomeJoints: HOME_A } } } });
    const other = withComponent(group('OtherMount'), 'AssetSocket', {}); setNodeId(other, 'nid-other-mount'); rail.add(other);
    lib.rail = dataUrlOf(await objectToGlb(rail));
    const doc = group('Layout');
    const placed = referenceNode('Rail', RAIL_ID, lib.rail, true, [0, 0, 0], 'lib-rail');
    const before = { [MOUNT]: { RobotIK: { HomeJoints: EDIT } } };
    setAssetOverrides(placed, { byAddress: before }); doc.add(placed);
    await load(await objectToGlb(doc));
    const robot = mount();
    expect(home(robot), 'load: outer B beats inner A').toEqual(EDIT);
    const root = registry().getNodeByAddress(RAIL_ID)!;
    await history!.applyOp({ id: 'other-socket', ts: 1, schemaV: 1, kind: 'setField', nodePath: pathOf(root),
      componentType: 'AssetOverrides', fieldName: 'byAddress', prev: before,
      value: { ...before, '#nid-other-mount': socketValue(lib, 'b') } } as RvOp);
    await viewer().whenSceneReady();
    expect(mount(), 'the first socket survives').toBe(robot);
    workingRobot(robot, 'unrelated edit');
    expect(home(robot), 'edit: outer B still wins').toEqual(EDIT);
    await history!.undo();
    await viewer().whenSceneReady();
    expect(home(robot), 'undo: outer B still wins').toEqual(EDIT);
    workingRobot(robot, 'undo');
  });

  it('wrapped robot root edit saves at the placement-root address and reopens without a child RobotIK', async () => {
    const lib = await library();
    // A real file scene around a transformed part: unwrap + neutral wrapper in ModelCache.
    const assetScene = new Scene(); assetScene.name = 'AuxScene'; setNodeId(assetScene, 'nid-asset-scene');
    const part = libraryRobot(HOME_A); part.position.set(0.25, 0.5, -0.75); assetScene.add(part);
    lib.robotA = dataUrlOf(await objectToGlb(assetScene));
    const base = await layout(lib, { direct: true });
    await load(base);
    const direct = registry().getNodeByAddress(DIRECT_ID)!;
    expect(viewer().placements.instanceOf(direct)!.baked.template.userData[RV_NEUTRAL_WRAPPER_KEY]).toBe(true);
    expect(direct.userData[RV_CARRIED_ROOT_ID_KEY]).toBe('nid-asset-scene');
    workingRobot(direct, 'wrapped fresh');
    const freshPart = registry().getNodeByAddress('nid-robot-root', DIRECT_ID)!;
    const partAddress = `${DIRECT_ID}#nid-robot-root`;
    expect(freshPart).not.toBeNull();
    expect(freshPart).not.toBe(direct);
    expect(registry().getAddressForNode(freshPart)).toBe(partAddress);
    // Planner placements floor-center their content after cloning. Compare the
    // loaded part's full placement-relative transform, not its raw file TRS.
    freshPart.updateWorldMatrix(true, false);
    const placementWorld = direct.matrixWorld.clone();
    const partInPlacement = placementWorld.clone().invert().multiply(freshPart.matrixWorld);
    expect(await setHome(direct, EDIT)).toMatchObject({ ok: true });
    const saved = await save(base);
    expect(savedOverrides(saved, DIRECT_ID)).toEqual({ '#nid-asset-scene': { RobotIK: { HomeJoints: EDIT } } });
    await load(saved);
    const reopened = registry().getNodeByAddress(DIRECT_ID)!;
    workingRobot(reopened, 'wrapped reopened');
    expect(home(reopened)).toEqual(EDIT);
    const child = registry().getNodeByAddress('nid-robot-root', DIRECT_ID)!;
    expect(child).not.toBeNull();
    expect(child, 'the transformed part retains its own address').not.toBe(reopened);
    expect(registry().getAddressForNode(child)).toBe(partAddress);
    child.updateWorldMatrix(true, false);
    const reopenedPartInPlacement = reopened.matrixWorld.clone().invert().multiply(child.matrixWorld);
    reopenedPartInPlacement.elements.forEach((value, i) => {
      expect(value, `part transform relative to placement [${i}]`).toBeCloseTo(partInPlacement.elements[i]!, 6);
    });
    reopened.matrixWorld.elements.forEach((value, i) => {
      expect(value, `placement world transform [${i}]`).toBeCloseTo(placementWorld.elements[i]!, 6);
    });
    expect(child.userData.realvirtual).not.toHaveProperty('RobotIK');
  });

  it('asset editor clears and sets a direct-root home override in the saved file, with undo/redo', async () => {
    const lib = await library();
    const doc = group('Layout');
    const direct = referenceNode('DirectRobot', DIRECT_ID, lib.robotA, true, [0, 0, 0], 'lib-robot-a');
    setAssetOverrides(direct, { byAddress: { '#nid-robot-root': { RobotIK: { HomeJoints: EDIT } } } }); doc.add(direct);
    const editor = await openEditorDocumentBytes('direct-robot.glb', await objectToGlb(doc), { mode: 'deferred' }); editors.push(editor);
    setActiveAssetContext({ viewer: editor.viewer, doc: editor.doc });
    setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: editor.doc,
      setField: editor.doc.setField.bind(editor.doc), unsetField: editor.doc.unsetField.bind(editor.doc),
      withTransaction: editor.doc.withTransaction.bind(editor.doc) });
    const root = editor.nodeById(DIRECT_ID);
    const registry = new CommandRegistry(); registry.register(robotHomeJointsDescriptor());
    const write = (joints: number[]) => registry.execute(COMMAND, { robotPath: editor.pathOf(root), joints }, { origin: 'mcp', viewer: editor.viewer });
    const exported = async () => toArrayBuffer(await exportAssetGlb(editor.root, 'Direct layout'));
    expect(home(root)).toEqual(EDIT);
    expect(await write([])).toMatchObject({ ok: true });
    expect(home(root)).toEqual(HOME_A);
    expect(savedOverrides(await exported(), DIRECT_ID)).toBeUndefined();
    await editor.doc.undo();
    expect(home(root)).toEqual(EDIT);
    expect(savedOverrides(await exported(), DIRECT_ID)).toEqual({ '#nid-robot-root': { RobotIK: { HomeJoints: EDIT } } });
    await editor.doc.redo();
    expect(home(root)).toEqual(HOME_A);
    expect(savedOverrides(await exported(), DIRECT_ID)).toBeUndefined();
    expect(await write(HOME_B)).toMatchObject({ ok: true });
    expect(home(root)).toEqual(HOME_B);
    expect(savedOverrides(await exported(), DIRECT_ID)).toEqual({ '#nid-robot-root': { RobotIK: { HomeJoints: HOME_B } } });
    await editor.doc.undo();
    expect(home(root)).toEqual(HOME_A);
    expect(savedOverrides(await exported(), DIRECT_ID)).toBeUndefined();
    await editor.doc.redo();
    expect(home(root)).toEqual(HOME_B);
    const saved = await exported();
    expect(savedOverrides(saved, DIRECT_ID)).toEqual({ '#nid-robot-root': { RobotIK: { HomeJoints: HOME_B } } });
    setActiveEditTarget(null);
    setActiveAssetContext(null);
    const reopened = await openEditorDocumentBytes('direct-robot-reopened.glb', saved, { mode: 'deferred' }); editors.push(reopened);
    const robot = reopened.nodeById(DIRECT_ID);
    expect(home(robot)).toEqual(HOME_B);
    expect(reopened.viewer.registry!.getByPath<RVRobotIK>('RobotIK', reopened.pathOf(robot))!.getAxisDrives()).toHaveLength(6);
    expect(robot.userData.realvirtual.RobotIK.TCP).toEqual({ address: '#nid-robot-tcp' });
  });

  it('setHomeJoints, save, reopen: six axes, the new home, override holds only HomeJoints', async () => {
    const lib = await library();
    const base = await layout(lib);
    await load(base);
    workingRobot(mount(), 'fresh load');
    expect(home(mount())).toEqual(HOME_A);
    expect(await setHome(mount(), EDIT)).toMatchObject({ ok: true });
    workingRobot(mount(), 'live edit');
    const saved = await save(base);
    expect(savedOverrides(saved)).toEqual({ [MOUNT]: { ...socketValue(lib, 'a'), RobotIK: { HomeJoints: EDIT } } });
    await load(saved);
    workingRobot(mount(), 'reopened');
    expect(home(mount())).toEqual(EDIT);
  });

  it('[] and the Inspector Revert remove the override field; undo/redo restore it; the save follows', async () => {
    const lib = await library();
    await load(await layout(lib));
    await setHome(mount(), EDIT);
    const withEdit = await save(await layout(lib));
    for (const clear of ['command', 'revert'] as const) {
      await load(withEdit);
      expect(home(mount())).toEqual(EDIT);
      if (clear === 'command') expect(await setHome(mount(), [])).toMatchObject({ ok: true });
      else await revertHome(mount());
      expect(history!.opCount, clear).toBe(1);
      expect(home(mount()), `${clear}: the library home is back`).toEqual(HOME_A);
      workingRobot(mount(), `${clear} live`);
      expect(savedOverrides(await save(withEdit)), `${clear}: no RobotIK husk`).toEqual({ [MOUNT]: socketValue(lib, 'a') });
      await history!.undo();
      expect(home(mount()), `${clear} undo`).toEqual(EDIT);
      expect(savedOverrides(await save(withEdit))![MOUNT]!.RobotIK).toEqual({ HomeJoints: EDIT });
      await history!.redo();
      expect(home(mount()), `${clear} redo`).toEqual(HOME_A);
      const cleared = await save(withEdit);
      expect(savedOverrides(cleared)).toEqual({ [MOUNT]: socketValue(lib, 'a') });
      await load(cleared);
      workingRobot(mount(), `${clear} reopened`);
      expect(home(mount())).toEqual(HOME_A);
    }
  });

  it('R2-3: socket A -> B, then Revert restores B\'s library home; save/reopen and undo/redo agree', async () => {
    const lib = await library();
    const base = await layout(lib);
    await load(base);
    await setHome(mount(), EDIT);
    const rail = registry().getNodeByAddress(RAIL_ID)!;
    const prev = structuredClone((rail.userData.realvirtual as { AssetOverrides: { byAddress: Overrides } }).AssetOverrides.byAddress);
    const next = { [MOUNT]: { ...socketValue(lib, 'b'), RobotIK: { HomeJoints: EDIT } } };
    await history!.applyOp({ id: 'swap', ts: 1, schemaV: 1, kind: 'setField', nodePath: pathOf(rail),
      componentType: 'AssetOverrides', fieldName: 'byAddress', value: next, prev } as RvOp);
    await viewer().whenSceneReady();
    workingRobot(mount(), 'robot B');
    expect(home(mount()), 'the override applies after B was carried').toEqual(EDIT);
    await revertHome(mount());
    expect(home(mount()), 'Revert = B\'s library value, not A\'s').toEqual(HOME_B);
    const reverted = await save(base);
    expect(savedOverrides(reverted)).toEqual({ [MOUNT]: socketValue(lib, 'b') });
    await history!.undo();
    expect(home(mount())).toEqual(EDIT);
    await history!.redo();
    expect(home(mount())).toEqual(HOME_B);
    await load(reverted);
    workingRobot(mount(), 'B reopened');
    expect(home(mount())).toEqual(HOME_B);
  });

  it('R1-4: an edit on a directly placed robot next to the socket robot survives save/reopen', async () => {
    const lib = await library();
    const base = await layout(lib, { direct: true });
    await load(base);
    const direct = registry().getNodeByAddress(DIRECT_ID)!;
    workingRobot(direct, 'direct fresh');
    expect(await setHome(direct, EDIT)).toMatchObject({ ok: true });
    expect(await setHome(mount(), HOME_B)).toMatchObject({ ok: true });
    const saved = await save(base);
    await load(saved);
    const reopened = registry().getNodeByAddress(DIRECT_ID)!;
    workingRobot(reopened, 'direct reopened');
    expect(home(reopened)).toEqual(EDIT);
    workingRobot(mount(), 'socket reopened');
    expect(home(mount())).toEqual(HOME_B);
  });
});
