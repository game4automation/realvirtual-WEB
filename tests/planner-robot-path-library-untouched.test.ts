// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** R6: a real project save must never write the separately backed library robot. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D } from 'three';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { parseNodeAddress, setNodeId } from '../src/core/engine/rv-node-id';
import { robotActivePaths } from '../src/core/engine/rv-robot-active-path';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { registerLibrarySourceProvider, type LibrarySource } from '../src/core/library/library-source-registry';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { bootRealLoaderViewer, dataUrlOf, jsonNodes, referenceNode } from './helpers/nested-placement-fixture';

// Match the existing save-routing tests: only thumbnail rendering is replaced;
// document serialization, backend writes, revisions and reload are production code.
vi.mock('../src/core/thumbnails/rv-thumbnail-write', async () =>
  (await import('./helpers/mock-thumbnail-write')).mockThumbnailWriteModule());

const DOC_ID = 'doc-r6-project', DOC_PATH = 'fixtures/r6-project.glb';
const LIB_ID = 'doc-r6-robot', LIB_PATH = 'fixtures/r6-robot.glb';
const PROVIDER = 'r6-library', SOURCE = 'prj-r6-library';
const ROBOT_ID = 'nid-addressed-robot';
const disposers: Array<() => void> = [];
let previousStore: SceneStore | null;

beforeEach(() => {
  localStorage.clear(); previousStore = getSceneStore();
  setActiveAssetContext(null); setActiveEditTarget(null);
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
});
afterEach(() => {
  disposers.splice(0).reverse().forEach(dispose => dispose());
  setSceneStore(previousStore!); setActiveAssetContext(null); setActiveEditTarget(null);
  vi.restoreAllMocks();
});

function assertNoPrograms(bytes: Uint8Array) {
  for (const node of jsonNodes(bytes)) {
    const rv = (node.extras as { realvirtual?: Record<string, unknown> } | undefined)?.realvirtual ?? {};
    for (const type of ['IKPath', 'IKTarget', 'MechanismPath']) expect(rv).not.toHaveProperty(type);
  }
}

async function openFresh() {
  const boot = await bootRealLoaderViewer(), viewer = boot.h.viewer;
  vi.spyOn(viewer.modes, 'activeMode', 'get').mockReturnValue('planner');
  const store = new SceneStore(viewer); setSceneStore(store);
  let closed = false;
  const close = () => { if (!closed) { closed = true; store.dispose(); boot.h.dispose(); } };
  disposers.push(close);
  await store.openDocument(DOC_ID, { updateUrl: false }); await viewer.whenSceneReady();
  return { viewer, registry: viewer.registry!, store, close };
}

async function fixture(nested: boolean) {
  // Reuse Phase A's addressed RobotIK + six drives, but start the reusable
  // library part with no authored program. Never read or edit canonical projects.
  const robotTree = addressedRobotTree();
  robotTree.getObjectByName('ExistingPath')!.removeFromParent();
  const libraryBefore = new Uint8Array(await exportAssetGlb(robotTree, robotTree.name));
  assertNoPrograms(libraryBefore);
  const library = installFakeDocumentProject({ id: SOURCE,
    documents: [{ id: LIB_ID, path: LIB_PATH, name: 'Reusable robot' }],
    files: { [LIB_PATH]: libraryBefore.slice() } });
  disposers.push(library.restore);
  Object.defineProperty(library.backend, 'writable', { value: false });
  const libraryWrite = vi.spyOn(library.backend, 'writeDocument');
  // Every other write-capable member of ProjectBackend; it declares no manifest writer.
  const libraryDelete = vi.spyOn(library.backend, 'deleteDocument');
  const libraryFlush = vi.spyOn(library.backend, 'flush');
  const libraryRead = vi.spyOn(library.backend, 'readDocument');
  const entry = { id: LIB_ID, documentId: LIB_ID, name: 'Reusable robot', category: 'robot' as const,
    libraryOrigin: { providerId: PROVIDER, sourceId: SOURCE } };
  const source: LibrarySource = {
    id: SOURCE, label: 'R6 fixture library', kind: 'project', writable: false, loaded: true,
    listEntries: () => [entry], getEntry: id => id === LIB_ID ? entry : null,
    async resolveAsset(id) {
      expect(id).toBe(LIB_ID);
      const read = await library.backend.readDocument({ path: LIB_PATH });
      if (!read) throw new Error('R6 library robot is missing');
      const url = URL.createObjectURL(new Blob([read.bytes as unknown as BlobPart], { type: 'model/gltf-binary' }));
      return { url, revokeUrl: () => URL.revokeObjectURL(url) };
    },
  };
  disposers.push(registerLibrarySourceProvider({ id: PROVIDER, listSources: () => [source], subscribe: () => () => {} }));
  const placement = new Object3D(); placement.name = 'LibraryRobot'; setNodeId(placement, 'outer');
  setAssetReference(placement, { assetId: LIB_ID, providerId: PROVIDER, sourceId: SOURCE });
  setPlacementMeta(placement, {});
  const root = new Group(); root.name = 'R6Cell';
  if (nested) {
    setNodeId(placement, 'inner');
    const assembly = new Group(); assembly.name = 'Assembly';
    const datum = new Object3D(); datum.name = 'Datum'; setNodeId(datum, 'datum');
    assembly.add(datum, placement);
    root.add(referenceNode('Outer', 'outer', dataUrlOf(await objectToGlb(assembly)), true, [0, 0, 0], 'r6-assembly'));
  } else root.add(placement);
  const datum = new Object3D(); datum.name = 'ProjectDatum'; setNodeId(datum, 'project-datum');
  datum.userData.realvirtual.Drive = { Direction: 'RotationY', TargetSpeed: 100 }; root.add(datum);
  const projectBefore = new Uint8Array(await objectToGlb(root));
  const project = installFakeDocumentProject({ documents: [{ id: DOC_ID, path: DOC_PATH, name: 'R6 project' }],
    files: { [DOC_PATH]: projectBefore.slice() } });
  disposers.push(project.restore);
  const f = await openFresh();
  for (const descriptor of createIkCommandDescriptors()) disposers.push(commandRegistry.register(descriptor));
  await commandRegistry.preload(['ik.path.create', 'ik.robot.teach']);
  const occurrence = nested ? 'outer/inner' : 'outer';
  const robotNode = f.registry.getNodeByAddress(ROBOT_ID, occurrence)!;
  expect(robotNode).not.toBeNull();
  const robot = f.registry.componentOn<RVRobotIK>(robotNode, 'RobotIK')!;
  expect(robot.getAxisDrives()).toHaveLength(6); expect(robot.getPaths()).toHaveLength(0);
  const robotAddress = `${occurrence}#${ROBOT_ID}`;
  const create = async () => {
    const before = f.store.document.opCount;
    // Exactly the arguments supplied by the production hover New path entry.
    const result = await commandRegistry.execute('ik.path.create', { robotPath: robotAddress,
      parentPath: f.registry.getPathForNode(f.viewer.currentModelRoot!)!, name: 'Program1',
      loopPath: false, speedOverride: 1 }, { viewer: f.viewer, origin: 'ui' });
    expect(result).toMatchObject({ ok: true });
    expect(robot.getPaths()).toHaveLength(1);
    const path = robot.getPaths()[0];
    expect(path.node.parent).toBe(f.viewer.currentModelRoot);
    expect(robotActivePaths(f.registry).resolve(robot).path).toBe(path);
    expect(f.store.document.opCount).toBe(before + 1);
    return path;
  };
  const assertLibraryUntouched = async () => {
    expect(libraryRead).toHaveBeenCalled();
    expect(libraryWrite).not.toHaveBeenCalled(); expect(library.writes).toEqual([]);
    expect(libraryDelete).not.toHaveBeenCalled(); expect(libraryFlush).not.toHaveBeenCalled();
    const after = await library.backend.readDocument({ path: LIB_PATH });
    expect(after).not.toBeNull();
    expect(after!.bytes).toEqual(libraryBefore);
    assertNoPrograms(after!.bytes);
  };
  return { ...f, robot, robotAddress, project, projectBefore, create, assertLibraryUntouched };
}

describe('R6: planner robot paths are project content; the library stays byte-identical', () => {
  it.each([false, true])('saves a path and two taught targets, then resolves saved addresses in a fresh document (nested: %s)', async nested => {
    const f = await fixture(nested), path = await f.create();
    for (let i = 0; i < 2; i++) {
      // Teach takes the runtime path supplied by its hover entry; its stored
      // RobotIK binding and target memberships must nevertheless be addresses.
      const result = await commandRegistry.execute('ik.robot.teach', { robotPath: f.registry.getPathForNode(f.robot.node)! },
        { viewer: f.viewer, origin: 'ui' });
      expect(result).toMatchObject({ ok: true, value: { createdPath: false } });
      expect(path.targets).toHaveLength(i + 1);
      expect(f.store.document.opCount).toBe(i + 2);
    }
    const pathAddress = f.registry.getAddressForNode(path.node)!;
    expect(pathAddress).toMatch(/^#[^#]+$/);
    const targetAddresses = path.targets.map(target => f.registry.getAddressForNode(target.node)!);
    expect(new Set(targetAddresses).size).toBe(2);
    const robotRef = { type: 'ComponentReference', componentType: 'RobotIK', address: f.robotAddress };
    const targetRefs = targetAddresses.map(address => ({ type: 'ComponentReference', componentType: 'IKTarget', address }));
    expect(path.node.userData.realvirtual.IKPath.RobotIK).toEqual(robotRef);
    expect(path.node.userData.realvirtual.IKPath.Path).toEqual(targetRefs);
    const taught = path.targets.map(target => ({ ...target.node.userData.realvirtual.IKTarget }));
    expect(await f.store.save()).toBe('saved');
    expect(f.project.writes).toHaveLength(1); expect(f.project.writes[0].relPath).toBe(DOC_PATH);
    expect(f.project.writes[0].expected).toEqual(expect.any(String));
    const saved = f.project.files.get(DOC_PATH)!.slice();
    expect(saved).not.toEqual(f.projectBefore);
    const serialized = jsonNodes(saved);
    const savedPath = serialized.find(node =>
      (node.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === parseNodeAddress(pathAddress).nodeId)!;
    const savedFields = (savedPath.extras as { realvirtual: { IKPath: { RobotIK: unknown; Path: unknown } } }).realvirtual.IKPath;
    expect(savedFields.RobotIK).toEqual(robotRef); expect(savedFields.Path).toEqual(targetRefs);
    const outer = serialized.find(node => (node.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === 'outer')!;
    expect(outer.children ?? []).toEqual([]);
    await f.assertLibraryUntouched();
    f.close();
    // This is a new viewer, registry, store and document, opened through the
    // backend containing the SAVED bytes, not a bake-only or live-tree check.
    const projectRead = vi.spyOn(f.project.backend, 'readDocument');
    const fresh = await openFresh();
    expect(projectRead).toHaveBeenCalled();
    expect(f.project.files.get(DOC_PATH)).toEqual(saved);
    expect(fresh.store.document).not.toBe(f.store.document);
    const reloadedNode = fresh.registry.getNodeByAddress(parseNodeAddress(pathAddress).nodeId)!;
    expect(reloadedNode).not.toBeNull();
    expect(reloadedNode).not.toBe(path.node);
    const reloaded = fresh.registry.componentOn<RVIKPath>(reloadedNode, 'IKPath')!;
    expect(reloaded.node.userData.realvirtual.IKPath.RobotIK).toEqual(robotRef);
    expect(reloaded.node.userData.realvirtual.IKPath.Path).toEqual(targetRefs);
    const robotIdentity = parseNodeAddress(f.robotAddress);
    expect(reloaded.robot?.node).toBe(fresh.registry.getNodeByAddress(robotIdentity.nodeId, robotIdentity.occurrence));
    expect(reloaded.node.parent).toBe(fresh.viewer.currentModelRoot);
    expect(reloaded.targets).toHaveLength(2);
    targetAddresses.forEach((address, i) => {
      const identity = parseNodeAddress(address); expect(identity.occurrence).toBe('');
      const node = fresh.registry.getNodeByAddress(identity.nodeId, identity.occurrence)!;
      expect(node).not.toBeNull(); expect(reloaded.targets[i].node).toBe(node);
      expect(node.parent).toBe(reloaded.node); expect(node.userData.realvirtual.IKTarget).toEqual(taught[i]);
    });
    await f.assertLibraryUntouched();
  });

  it.each([false, true])('undoes New path before a real save, leaving no saved program (nested: %s)', async nested => {
    const f = await fixture(nested);
    // An independent project edit keeps Save dirty after Undo. Otherwise a
    // clean no-op save could pass without testing the serializer or backend.
    await f.store.applyOp({ id: 'r6-keep-save-dirty', ts: Date.now(), schemaV: 1, kind: 'setField',
      nodePath: f.registry.getPathForNode(f.registry.getNodeByAddress('project-datum')!)!,
      componentType: 'Drive', fieldName: 'TargetSpeed', value: 125, prev: 100 });
    const beforeCreate = f.store.document.opCount;
    const path = await f.create();
    expect(f.store.document.opCount).toBe(beforeCreate + 1);
    const address = f.registry.getAddressForNode(path.node)!;
    await f.store.undo();
    expect(f.store.document.opCount).toBe(beforeCreate); expect(f.robot.getPaths()).toHaveLength(0);
    expect(f.registry.getNodeByAddress(parseNodeAddress(address).nodeId)).toBeNull();
    expect(await f.store.save()).toBe('saved'); expect(f.project.writes).toHaveLength(1);
    expect(f.project.writes[0].relPath).toBe(DOC_PATH);
    assertNoPrograms(f.project.files.get(DOC_PATH)!);
    f.close(); const fresh = await openFresh();
    expect(fresh.registry.getNodeByAddress(parseNodeAddress(address).nodeId)).toBeNull();
    expect(fresh.registry.getAll('IKPath')).toHaveLength(0); expect(fresh.registry.getAll('IKTarget')).toHaveLength(0);
    expect(fresh.registry.getNodeByAddress('project-datum')!.userData.realvirtual.Drive.TargetSpeed).toBe(125);
    await f.assertLibraryUntouched();
  });
});
