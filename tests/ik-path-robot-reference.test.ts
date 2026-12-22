// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * E2 integration through the real viewer, GLB bytes, bake and PlacementInstancer.
 * The synthetic rig has no library dependency. The FK oracle tests binding,
 * authoring and replay plumbing; it makes no claim about solver accuracy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The external-target selection test exercises the development point editor gizmo.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import { Euler, Matrix4, Quaternion, Scene, Vector3 } from 'three';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { getNodeId, setNodeId } from '../src/core/engine/rv-node-id';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { robotsForIKSelection, type RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { computeSurvival, referenceBakeTargetOf } from '../src/core/engine/rv-bake-survival';
import { getFieldDescriptor } from '../src/core/engine/rv-component-registry';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { getProblems, IK_PROBLEM_CODES, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { referenceTargetOf } from '../src/core/hmi/rv-reference-field';
import { withSeededDefaults } from '../src/core/hmi/rv-component-section';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import '../src/core/hmi/rv-ik-path-field-renderer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ikEditStore, type PoseField } from '../src/core/hmi/ik-edit-store';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { McpRobotTools, ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import type { IKPathVisualizerPlugin } from '../src/plugins/ik-path-visualizer-plugin';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { group, withComponent } from './fixtures/bake-fixture';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { fkOracleProvider } from './helpers/robot-fk-oracle';
import { executeValue } from './helpers/execute-value';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import { bootRealLoaderViewer, dataUrlOf, referenceNode, tick, type Booted } from './helpers/nested-placement-fixture';

// The renderer loads its editor chunk on demand; under load on a test machine that takes longer
// than findBy's 1 s default (RAZOR 2026-11-27: 2.7 s), so the first wait gets a real budget.
const LAZY_PANEL = { timeout: 10_000 };

const state = vi.hoisted(() => ({ store: null as SceneStore | null, bodies: new Map<string, Uint8Array>(), revision: 0 }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async (slot: string) => {
    const glb = state.bodies.get(slot);
    return glb ? { glb, revision: `rev-${slot}`, target: 'opfs' as const } : null;
  }),
  writeSceneGlbBody: vi.fn(async (write: { sceneId: string; glb: Uint8Array }) => {
    state.bodies.set(write.sceneId, write.glb);
    return { revision: `rev-${++state.revision}`, target: 'opfs' as const };
  }),
  dropSceneGlbBody: vi.fn(async (slot: string) => { state.bodies.delete(slot); }),
  sceneGlbBodyRevision: vi.fn(async () => null),
}));

const DOC = 'doc-ik-reference';
const FILE = 'scenes/IKReference.glb';
const ROBOT = 'nid-addressed-robot';
const P1 = 'plc-robot-one';
const P2 = 'plc-robot-two';
const ANGLES = [20, -15, 25, 10, -20, 15];
let booted: Booted | null = null;
let project: FakeDocumentProject | null = null;
let assetUrl = '';
let restoreUrl = '';
let openGate: (() => void) | null = null;

beforeEach(async () => {
  restoreUrl = window.location.href;
  localStorage.clear();
  clearAllScenes(); clearAllDocumentAliases(); setDraftScope(null);
  clearSceneMutationListeners(); setOpenDocumentBase(null); resetProjectStore(); resetProblemsForTests();
  await __clearDraftStoresForTests();
  state.bodies.clear();
  ensureIkCommandsRegistered();
  const tree = addressedRobotTree();
  const robot = tree.children[0];
  robot.remove(robot.getObjectByName('ExistingPath')!);
  Object.assign(robot.userData.realvirtual.RobotIK, { a1: 0, a2: 0, b: 0, c1: 0.1, c2: 0.2, c3: 0.1, c4: 0.1 });
  tree.traverse(n => {
    if (n.userData.realvirtual?.Drive) Object.assign(n.userData.realvirtual.Drive, { TargetSpeed: 180, UseAcceleration: false });
  });
  assetUrl = dataUrlOf(await exportAssetGlb(tree, tree.name));
});

afterEach(() => {
  openGate?.(); openGate = null;
  cleanup();
  state.store?.dispose(); state.store = null;
  booted?.h.dispose(); booted = null;
  project?.restore(); project = null;
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  resetProblemsForTests(); resetProjectStore(); clearAllScenes(); clearAllDocumentAliases();
  setOpenDocumentBase(null); clearSceneMutationListeners();
  window.history.replaceState(window.history.state, '', restoreUrl);
  vi.restoreAllMocks();
});

function ref(address: string) { return { type: 'ComponentReference', componentType: 'RobotIK', address }; }
function pathNode(name: string, address?: string | null) {
  const node = withComponent(group(name), 'IKPath', { Path: [], ...(address === undefined ? {} : { RobotIK: address === null ? null : ref(address) }) });
  setNodeId(node, `nid-path-${name}`);
  return node;
}
function layout(two = false, authoredPath = false) {
  const root = group('Project');
  root.add(referenceNode('RobotOne', P1, assetUrl, true, [1, 0, 0], 'cat:synthetic-robot'));
  if (two) root.add(referenceNode('RobotTwo', P2, assetUrl, true, [3, 0, 0], 'cat:synthetic-robot'));
  if (authoredPath) root.add(pathNode('ProjectPath', `${P1}#${ROBOT}`));
  return root;
}

async function boot(bytes: ArrayBuffer, gated = false) {
  booted = await bootRealLoaderViewer();
  const { viewer } = booted.h;
  viewer.use(new LayoutPlannerPlugin());
  if (gated) {
    const gate = new Promise<void>(resolve => { openGate = resolve; });
    // Delay only placement decoding; both sides still parse the actual GLB bytes.
    viewer.placements.setModelCache(new ModelCache({
      parseAsync: async (data, path) => { await gate; return gltfLoader.parseAsync(data, path); },
    } as typeof gltfLoader, {
      uber: () => viewer.placementUberMaterial, isWebGPU: () => viewer.isWebGPU,
      pickPort: () => createPickBuildPort({ createWorker: () => null }),
    }));
  }
  project = installFakeDocumentProject({
    documents: [{ id: DOC, path: FILE, name: 'IKReference' }], files: { [FILE]: new Uint8Array(bytes) },
  });
  const store = state.store = new SceneStore(viewer);
  await store.openDocument(DOC, { updateUrl: false });
  if (!gated) await viewer.whenSceneReady();
  return { viewer, store, tools: new McpRobotTools(() => viewer) };
}

function paths() { return booted!.h.viewer.registry!.getAll<RVIKPath>('IKPath').map(r => r.instance); }
function robots() { return booted!.h.viewer.registry!.getAll<RVRobotIK>('RobotIK').map(r => r.instance); }
function pathAt(path: string) { return booted!.h.viewer.registry!.getByPath<RVIKPath>('IKPath', path)!; }
function robotAt(occurrence: string) {
  const registry = booted!.h.viewer.registry!;
  return registry.componentOn<RVRobotIK>(registry.getNodeByAddress(ROBOT, occurrence)!, 'RobotIK')!;
}
async function execute(command: string, args: Record<string, unknown> = {}) {
  const answer = JSON.parse(await executeValue(booted!.h.viewer, command, args));
  expect(answer.error, JSON.stringify(answer)).toBeUndefined();
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  return answer;
}
function pose(robot: RVRobotIK, angles: number[]) {
  const chain = robot.getJointChain()!;
  expect(chain).not.toBeNull();
  const fk = chainFk(chain, angles);
  const local = new Matrix4().compose(new Vector3(...fk.tcp.pos), new Quaternion(...fk.tcp.quat), new Vector3(1, 1, 1));
  const world = new Matrix4().multiplyMatrices(robot.node.matrixWorld, local);
  const p = new Vector3(), q = new Quaternion(), s = new Vector3();
  world.decompose(p, q, s);
  const e = new Euler().setFromQuaternion(q, 'XYZ');
  return { positionJson: JSON.stringify(p.toArray()), rotationJson: JSON.stringify([e.x, e.y, e.z].map(r => r * 180 / Math.PI)) };
}
function teach(robot: RVRobotIK) {
  const oracle = fkOracleProvider(robot.getJointChain()!);
  oracle.teach(ANGLES); oracle.teach([0, 0, 0, 0, 0, 0]);
  ikSolverRegistry.register(oracle); ikSolverRegistry.resetLiveSolveClaims();
}
function runAndCheck(path: RVIKPath) {
  const robot = path.robot!;
  const tcp = robot.getTcpNode()!;
  const before = new Vector3().setFromMatrixPosition(tcp.matrixWorld);
  path.startPath();
  for (let i = 0; i < 1800 && path.PathIsActive; i++) tick(booted!.h, 1);
  // Refresh the same live world matrices the renderer reads, without forcing
  // frozen baked nodes to rebuild their matrices from local transforms.
  booted!.h.viewer.scene.updateMatrixWorld();
  expect(path.PathIsFinished).toBe(true);
  const after = new Vector3().setFromMatrixPosition(tcp.matrixWorld);
  expect(after.distanceTo(before)).toBeGreaterThan(0.001);
  expect(after.distanceTo(new Vector3().setFromMatrixPosition(path.targets.at(-1)!.node.matrixWorld)) * 1000).toBeLessThan(0.01);
}
async function reload() {
  expect(await state.store!.save()).toBe('saved');
  await state.store!.openDocument(DOC, { updateUrl: false });
  await booted!.h.viewer.whenSceneReady();
}

async function setRobotReference(path: RVIKPath, value: unknown) {
  await state.store!.applyOp({ id: `set-robot-${state.store!.document.ops.length}`, ts: Date.now(), schemaV: 1,
    kind: 'setField', nodePath: booted!.h.viewer.registry!.getPathForNode(path.node)!, componentType: 'IKPath',
    fieldName: 'RobotIK', value, prev: path.node.userData.realvirtual.IKPath.RobotIK });
}

describe('plan-2306 E2 — addressed IKPath robot binding', () => {
  it('B16: creates beside the placement in one history step; target, replay, undo/redo and save/reload survive', async () => {
    const { viewer, store, tools } = await boot(await objectToGlb(layout()));
    expect(viewer.bakeRegistry.stats().instances).toBe(1);
    const registry = viewer.registry!;
    const robot = robotAt(P1);
    teach(robot);
    const robotPath = registry.getPathForNode(robot.node)!;
    expect(commandRegistry.enabled('ik.path.create', { robotPath }, viewer)).toBe(true);
    const created = await execute('ik.path.create', { robotPath, name: 'ProjectMotion' });
    expect(created).toMatchObject({ ok: true, persistence: 'scene', boundToRobot: true });
    let path = pathAt(created.path);
    const placement = registry.getNodeByAddress(P1)!;
    expect(path.node.parent).toBe(placement.parent);
    expect(path.node.userData.realvirtual.IKPath.RobotIK).toEqual(ref(`${P1}#${ROBOT}`));
    expect(viewer.ikPaths).toContain(path);
    await store.undo();
    expect(registry.getNode(created.path)).toBeNull();
    expect(robot.getPaths()).toEqual([]);
    await store.redo();
    path = pathAt(created.path);
    expect(robot.getPaths()).toEqual([path]);
    const target = await execute('ik.target.add', { pathPath: created.path, ...pose(robot, ANGLES) });
    expect(registry.docOccurrenceOf(registry.getNode(target.path)!)).toBe('');
    runAndCheck(path);
    const listed = JSON.parse(await tools.queryList());
    expect(listed.robots[0].ikPaths.map((p: { path: string }) => p.path)).toContain(created.path);
    expect(JSON.parse(await tools.queryPathInspect(created.path))).toMatchObject({ targetCount: 1, robot: robotPath });
    const written = path.node.userData.realvirtual.IKPath.RobotIK.address;
    await reload();
    path = paths()[0];
    expect(path.node.userData.realvirtual.IKPath.RobotIK.address).toBe(written);
    expect(path.robot).toBe(robotAt(P1));
    runAndCheck(path);
    expect(getProblems().filter(p => /NodeNotFound|nested-structure-refused/.test(p.code + p.detail))).toEqual([]);
  }, 180_000);

  it('plan-2318 F-F: a robot placed at the top level of an UNNAMED layout root gets a project path at the root', async () => {
    // A new planner layout starts from the empty GLB (empty-glb.ts): an
    // UNNAMED glTF scene, so the layout root's registry path is '' - a valid
    // project parent, not 'outside the project model'. Two placements keep
    // the loader from unwrapping the scene into its only child.
    const root = new Scene();
    for (const child of [...layout(true).children]) root.add(child);
    const { viewer, store, tools } = await boot(await objectToGlb(root));
    const registry = viewer.registry!;
    const robot = robotAt(P1);
    const placement = registry.getNodeByAddress(P1)!;
    expect(registry.getPathForNode(placement.parent!)).toBe('');
    const robotPath = registry.getPathForNode(robot.node)!;
    expect(commandRegistry.enabled('ik.path.create', { robotPath }, viewer)).toBe(true);
    const created = await execute('ik.path.create', { robotPath, name: 'TopLevelMotion' });
    expect(created).toMatchObject({ ok: true, persistence: 'scene', boundToRobot: true });
    const path = pathAt(created.path);
    expect(path.node.parent).toBe(placement.parent);
    expect(registry.docOccurrenceOf(path.node)).toBe('');
    expect(path.node.userData.realvirtual.IKPath.RobotIK).toEqual(ref(`${P1}#${ROBOT}`));
    expect(store.document.ops).toHaveLength(1);
    teach(robot);
    const target = await execute('ik.target.add', { pathPath: created.path, ...pose(robot, ANGLES) });
    expect(registry.docOccurrenceOf(registry.getNode(target.path)!)).toBe('');
    runAndCheck(path);
    const opsBefore = store.document.ops.length;
    // Storing INTO the placed robot stays refused (node-identity rule 9).
    const into = JSON.parse(await tools.createPath(robotPath, 'Into', undefined, undefined, robotPath));
    expect(into.error).toMatch(/placed content/);
    expect(store.document.ops).toHaveLength(opsBefore);
    await reload();
    const reloaded = paths();
    expect(reloaded.map(p => p.node.name)).toEqual(['TopLevelMotion']);
    expect(reloaded[0].node.parent).toBe(viewer.registry!.getNodeByAddress(P1)!.parent);
    expect(reloaded[0].node.userData.realvirtual.IKPath.RobotIK.address).toBe(`${P1}#${ROBOT}`);
    expect(reloaded[0].robot).toBe(robotAt(P1));
    expect(reloaded[0].targets).toHaveLength(1);
  }, 180_000);

  it('records the resolved unnamed project root explicitly in the path-create macro line', async () => {
    const root = new Scene();
    for (const child of [...layout(true).children]) root.add(child);
    const { viewer, store } = await boot(await objectToGlb(root)), registry = viewer.registry!;
    const robot = robotAt(P1), robotPath = registry.getPathForNode(robot.node)!;
    expect(registry.getPathForNode(viewer.currentModelRoot!)).toBe('');
    expect(registry.findNodeForUser('')).toBeNull(); expect(registry.findNodeForUser('/')).toBeNull();
    const recorder = new MacroRecorder(), book = macroBookOf(store.document);
    recorder.start(store.document, book, 'Root program', { id: DOC, name: 'IK reference' });
    const outcome = await runCommandStep({ command: 'ik.path.create', args: { robotPath, name: 'RootProgram' }, viewer,
      registry: commandRegistry, recorder, doc: store.document });
    recorder.stop();
    expect(outcome.result).toMatchObject({ ok: true, value: { path: '/RootProgram', active: true } });
    expect(outcome.recorded).toBe(true); expect(store.document.opCount).toBe(1);
    const identities = { robotPath: registry.getAddressForNode(robot.node),
      parentPath: registry.getAddressForNode(viewer.currentModelRoot!), nodeId: expect.any(String) };
    expect(book.macros.get('Root program')!.steps).toHaveLength(1);
    expect(book.macros.get('Root program')!.steps[0]).toMatchObject({ kind: 'command', command: 'ik.path.create', args: {
      ...identities, name: 'RootProgram', loopPath: false, speedOverride: 1,
    } });
    expect(outcome.args).toEqual({ ...identities, name: 'RootProgram', loopPath: false, speedOverride: 1 });
    expect(registry.getNode('/RootProgram')!.parent).toBe(viewer.currentModelRoot);
    await store.undo();
    const legacy = { ...(outcome.args as Record<string, unknown>), parentPath: '' };
    expect(commandRegistry.enabled('ik.path.create', legacy, viewer)).toBe(true);
    expect(await execute('ik.path.create', legacy)).toMatchObject({ path: '/RootProgram' });
    expect(registry.getNode('/RootProgram')!.parent).toBe(viewer.currentModelRoot);
    // startOnPlay sets IKPath.StartPath (the path runs on Play) and is recorded only when set.
    recorder.start(store.document, book, 'Auto program', { id: DOC, name: 'IK reference' });
    const started = await runCommandStep({ command: 'ik.path.create', args: { robotPath, name: 'AutoProgram', startOnPlay: true, loopPath: true },
      viewer, registry: commandRegistry, recorder, doc: store.document });
    recorder.stop();
    expect(started.result).toMatchObject({ ok: true, value: { path: '/AutoProgram' } });
    expect(book.macros.get('Auto program')!.steps[0]).toMatchObject({ kind: 'command', command: 'ik.path.create', args: {
      ...identities, name: 'AutoProgram', loopPath: true, speedOverride: 1, startOnPlay: true,
    } });
    const auto = registry.getNode('/AutoProgram')!.userData.realvirtual.IKPath;
    expect(auto).toMatchObject({ StartPath: true, LoopPath: true });
    expect(registry.getNode('/RootProgram')!.userData.realvirtual.IKPath.StartPath).toBe(false);
  }, 180_000);

  it('binds two occurrences of the same asset by instance; explicit parentPath is only storage', async () => {
    const root = layout(true);
    const folder = group('ProjectPaths');
    // An explicit merge claim keeps a chosen empty authoring folder through bake.
    folder.userData.realvirtual = { BakeRole: 'merge' };
    setNodeId(folder, 'nid-project-paths'); root.add(folder);
    const { viewer } = await boot(await objectToGlb(root));
    const registry = viewer.registry!;
    const folderPath = registry.getPathForNode(registry.getNodeByAddress('nid-project-paths')!)!;
    for (const occurrence of [P1, P2]) {
      const robot = robotAt(occurrence);
      const created = await execute('ik.path.create', { robotPath: registry.getPathForNode(robot.node), parentPath: folderPath, name: occurrence });
      const path = pathAt(created.path);
      expect(path.node.parent).toBe(registry.getNode(folderPath));
      expect(path.robot).toBe(robot);
      expect(path.node.userData.realvirtual.IKPath.RobotIK.address).toBe(`${occurrence}#${ROBOT}`);
      expect(robot.getPaths()).toEqual([path]);
    }
    const before = state.store!.document.ops.length;
    expect(JSON.parse(await executeValue(viewer, 'ik.path.create', { robotPath: 'Robot' })).error).toMatch(/ambiguous/i);
    expect(state.store!.document.ops).toHaveLength(before);
    await reload();
    for (const occurrence of [P1, P2]) {
      const robot = robotAt(occurrence);
      expect(robot.getPaths().map(p => p.node.name)).toEqual([occurrence]);
      expect(robot.getPaths()[0].node.userData.realvirtual.IKPath.RobotIK.address).toBe(`${occurrence}#${ROBOT}`);
    }
  }, 180_000);

  it('assigns a path under A exclusively to B; invalid, null and absent references remain distinct', async () => {
    const root = group('Project');
    for (const prefix of ['a', 'b']) {
      const tree = addressedRobotTree();
      // These are two robots in ONE document, so all local ids must be unique.
      const robot = tree.children[0]; robot.name = prefix.toUpperCase();
      robot.remove(robot.getObjectByName('ExistingPath')!);
      robot.traverse(n => { const id = getNodeId(n); if (id) setNodeId(n, `${prefix}-${id}`); });
      setNodeId(robot, `${prefix}-robot`);
      const raw = robot.userData.realvirtual.RobotIK;
      Object.assign(raw, { a1: 0, a2: 0, b: 0, c1: 0.1, c2: 0.2, c3: 0.1, c4: 0.1 });
      robot.traverse(n => {
        if (n.userData.realvirtual?.Drive) Object.assign(n.userData.realvirtual.Drive, { TargetSpeed: 180, UseAcceleration: false });
      });
      raw.Axis = raw.Axis.map((r: { address: string }) => ({ ...r, address: r.address.replace('#', `#${prefix}-`) }));
      raw.TCP.address = raw.TCP.address.replace('#', `#${prefix}-`);
      if (prefix === 'a') {
        const toB = pathNode('ToB', '#b-robot');
        const target = withComponent(group('SiblingTarget'), 'IKTarget', { AxisPos: ANGLES });
        setNodeId(target, 'nid-sibling-target');
        toB.userData.realvirtual.IKPath.Path = [{ type: 'ComponentReference', componentType: 'IKTarget', address: '#nid-sibling-target' }];
        robot.add(toB, target, pathNode('Broken', '#absent'), pathNode('Inherited'), pathNode('Null', null));
      }
      root.add(robot);
    }
    const { viewer } = await boot(await objectToGlb(root));
    const [a, b] = ['a', 'b'].map(prefix => viewer.registry!.componentOn<RVRobotIK>(viewer.registry!.getNodeByAddress(`${prefix}-robot`)!, 'RobotIK')!);
    const toB = paths().find(p => p.node.name === 'ToB')!;
    const broken = paths().find(p => p.node.name === 'Broken')!;
    expect(toB.robot).toBe(b); expect(toB.axesAvailable).toBe(6);
    expect(a.getPaths().map(p => p.node.name).sort()).toEqual(['Inherited', 'Null']);
    expect(b.getPaths()).toEqual([toB]);
    expect(broken.robot).toBeNull(); expect(broken.axesAvailable).toBe(0);
    broken.startPath(); expect(broken.PathIsActive).toBe(false);
    expect(robotsForIKSelection(viewer.registry!, toB.node)).toEqual([b]);
    expect(robotsForIKSelection(viewer.registry!, toB.targets[0].node)).toEqual([b]);
    expect(robotsForIKSelection(viewer.registry!, broken.node)).toEqual([]);
    teach(b);
    await execute('ik.target.set', { targetPath: viewer.registry!.getPathForNode(toB.targets[0].node), ...pose(b, ANGLES) });
    runAndCheck(toB);
    expect(a.getAxisDrives().map(d => d.currentPosition)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(getProblems().filter(p => p.code === IK_PROBLEM_CODES.pathRobotUnresolved)).toHaveLength(1);
    await setRobotReference(broken, ref('#b-robot'));
    expect(broken.robot).toBe(b); expect(broken.axesAvailable).toBe(6);
    expect(getProblems().filter(p => p.code === IK_PROBLEM_CODES.pathRobotUnresolved)).toEqual([]);
  }, 180_000);

  it('waits for a late placement; reassigning a queued reference cannot resurrect its old robot', async () => {
    const root = layout(true, true);
    const { viewer } = await boot(await objectToGlb(root), true);
    const path = paths()[0];
    const registry = viewer.registry!;
    expect(registry.resolveRef(path.node, ref(`${P1}#${ROBOT}`)).status).toBe('pending');
    expect(registry.pendingRefCount()).toBeGreaterThan(0);
    expect(path.robot).toBeNull(); expect(path.axesAvailable).toBe(0);
    expect(getProblems().filter(p => p.code === IK_PROBLEM_CODES.pathRobotUnresolved)).toEqual([]);
    await setRobotReference(path, ref(`${P2}#${ROBOT}`));
    openGate!(); openGate = null;
    await viewer.whenSceneReady();
    expect(path.robot).toBe(robotAt(P2)); expect(path.axesAvailable).toBe(6);
    expect(robotAt(P1).getPaths()).toEqual([]); expect(robotAt(P2).getPaths()).toEqual([path]);
    expect(path.node.userData.realvirtual.IKPath.RobotIK).toEqual(ref(`${P2}#${ROBOT}`));
    teach(robotAt(P2));
    await execute('ik.target.add', { pathPath: registry.getPathForNode(path.node), ...pose(robotAt(P2), ANGLES) });
    runAndCheck(path);
    expect(robotAt(P1).getAxisDrives().map(d => d.currentPosition)).toEqual([0, 0, 0, 0, 0, 0]);
  }, 180_000);

  it('removes the placement completely, undoes removal, rebinds the new robot and drives its real TCP', async () => {
    const { viewer, store } = await boot(await objectToGlb(layout()));
    let robot = robotAt(P1); teach(robot);
    const created = await execute('ik.path.create', { robotPath: viewer.registry!.getPathForNode(robot.node), name: 'RestoreMotion' });
    const path = pathAt(created.path);
    await execute('ik.target.add', { pathPath: viewer.registry!.getPathForNode(path.node), ...pose(robot, ANGLES) });
    const written = path.node.userData.realvirtual.IKPath.RobotIK.address;
    await store.applyOp({ id: 'remove-robot-placement', ts: Date.now(), schemaV: 1, kind: 'removePlacement', placementId: P1,
      placement: { id: P1, catalogId: 'cat:synthetic-robot', glbUrl: assetUrl, label: 'RobotOne', position: [1, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } });
    expect(robots()).toEqual([]);
    expect(viewer.registry!.getNodeByAddress(ROBOT, P1)).toBeNull();
    expect(path.robot).toBeNull(); expect(path.axesAvailable).toBe(0);
    expect(path.node.userData.realvirtual.IKPath.RobotIK.address).toBe(written);
    path.startPath(); expect(path.PathIsActive).toBe(false);
    await store.undo();
    await viewer.whenSceneReady();
    const restored = robotAt(P1);
    expect(restored).not.toBe(robot); robot = restored;
    expect(path.robot).toBe(robot); expect(path.axesAvailable).toBe(6);
    expect(getProblems().filter(p => p.code === IK_PROBLEM_CODES.pathRobotUnresolved)).toEqual([]);
    runAndCheck(path);
  }, 180_000);

  it('selects an external target through Path[] membership, shows its gizmo, re-solves an edit and saves it', async () => {
    const { viewer } = await boot(await objectToGlb(layout(false, true)));
    const robot = robotAt(P1); teach(robot);
    const path = paths()[0];
    const pathPath = viewer.registry!.getPathForNode(path.node)!;
    const added = await execute('ik.target.add', { pathPath, ...pose(robot, ANGLES) });
    const target = path.targets[0];
    const edit = new IKTargetEditPlugin();
    viewer.use(edit);
    // The component trigger already installed this plugin; use() ignores a duplicate.
    const visualizer = viewer.getPlugin<IKPathVisualizerPlugin>('ik-path-visualizer');
    expect(visualizer).toBeDefined();
    const point = new Vector3().setFromMatrixPosition(target.node.matrixWorld);
    viewer.camera.position.copy(point).add(new Vector3(1, 1, 2)); viewer.camera.lookAt(point); viewer.camera.updateMatrixWorld(true);
    viewer.selectionManager.select(added.path);
    expect(robotsForIKSelection(viewer.registry!, target.node)).toEqual([robot]);
    const shown = (visualizer as unknown as { shown: Map<RVIKPath, unknown> }).shown;
    expect(shown.has(path)).toBe(true);
    const canvas = viewer.renderer.domElement;
    const rect = canvas.getBoundingClientRect(); const projected = point.clone().project(viewer.camera);
    const click = { bubbles: true, button: 0, pointerId: 1,
      clientX: rect.left + (projected.x + 1) * rect.width / 2, clientY: rect.top + (1 - projected.y) * rect.height / 2 };
    canvas.dispatchEvent(new PointerEvent('pointerdown', click));
    // Selection already activates this point. Pressing its gizmo starts a drag;
    // finish the click before the numeric controller can accept pose edits.
    canvas.dispatchEvent(new PointerEvent('pointerup', click));
    const gizmo = (edit as unknown as { gizmo: { visible: boolean; isDragging: boolean } | null }).gizmo;
    expect(gizmo?.visible).toBe(true);
    expect(gizmo?.isDragging).toBe(false);
    expect(ikEditStore.getSnapshot()?.path).toBe(added.path);
    const movedAngles = [-15, 20, -10, 15, 5, -20];
    const oracle = fkOracleProvider(robot.getJointChain()!); oracle.teach(movedAngles); ikSolverRegistry.register(oracle);
    const desired = pose(robot, movedAngles);
    const values: number[] = [...JSON.parse(desired.positionJson).map((v: number) => v * 1000), ...JSON.parse(desired.rotationJson)];
    const fields: PoseField[] = ['x', 'y', 'z', 'rx', 'ry', 'rz'];
    const beforeEdits = state.store!.document.ops.length;
    // Exercise the real quick-edit controller used by the gizmo's popover.
    // Drain each document step before the next numeric edit captures its prev pose.
    for (let i = 0; i < fields.length; i++) {
      const controller = ikEditStore.getController(); expect(controller).not.toBeNull();
      controller!.setPose(fields[i], values[i]);
      await whenDocumentSettled(state.store!);
      expect(state.store!.document.ops).toHaveLength(beforeEdits + i + 1);
    }
    expect(target.AxisPos).toEqual(movedAngles);
    viewer.selectionManager.clear();
    await reload();
    expect(paths()[0].targets[0].AxisPos).toEqual(movedAngles);
    expect(paths()[0].robot).toBe(robotAt(P1));
    runAndCheck(paths()[0]);
  }, 180_000);

  it('exposes the schema picker even when empty and retires the new problem on model clear', async () => {
    const root = layout(false, true); root.children.at(-1)!.userData.realvirtual.IKPath.RobotIK = ref(`${P1}#missing-id`);
    const { viewer } = await boot(await objectToGlb(root));
    expect(getFieldDescriptor('IKPath', 'RobotIK')?.type).toBe('componentRef');
    expect(referenceTargetOf('IKPath', 'RobotIK')).toEqual({ kind: 'component', componentType: ['RobotIK', 'AssetSocket'] });
    expect(referenceBakeTargetOf('IKPath', 'RobotIK')).toBe('merge');
    // Scalar ComponentReference values are visited automatically. The explicit
    // row documents merge semantics; it does not add a second claim mechanism.
    const raw = group('BakeProbe'); const target = group('RobotTarget');
    const owner = withComponent(group('Path'), 'IKPath', { RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', path: 'RobotTarget' } });
    raw.add(target, owner);
    const survival = computeSurvival(raw, { getNode: p => p === 'RobotTarget' ? target : null });
    expect(survival.incoming.get(target)).toBe('merge'); expect(survival.survives(target)).toBe(true);
    expect(withSeededDefaults('IKPath', {}).RobotIK).toBeNull();
    const Renderer = fieldRendererRegistry.getRenderer('IKPath', 'RobotIK')!;
    const onEdit = vi.fn();
    render(createElement(Renderer, { value: null, fieldName: 'RobotIK', componentType: 'IKPath',
      nodePath: viewer.registry!.getPathForNode(paths()[0].node)!, viewer, signalStore: viewer.signalStore, onEdit }));
    const choose = await screen.findByRole('button', { name: 'RobotIK: choose RobotIK or AssetSocket' }, LAZY_PANEL);
    expect(choose.textContent).toContain('(parent robot)');
    fireEvent.click(choose);
    expect(await screen.findByRole('option', { name: /^(?:Use )?Robot$/ }, LAZY_PANEL)).toBeTruthy();
    expect(onEdit).not.toHaveBeenCalled();
    expect(getProblems().some(p => p.code === IK_PROBLEM_CODES.pathRobotUnresolved)).toBe(true);
    viewer.clearModel();
    expect(getProblems().filter(p => p.code === IK_PROBLEM_CODES.pathRobotUnresolved)).toEqual([]);
  }, 180_000);
});
