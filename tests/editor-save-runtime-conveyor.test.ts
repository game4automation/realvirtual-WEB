// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #515: runtime products never become authored document content.
 *
 * Browser test: the real viewer/editor load and binary GLTFExporter use DOM,
 * WebGL and FileReader (see create-test-viewer and rv-asset-glb-export.test).
 * Runtime binding, authoring load, helper pruning and export are all real.
 * Step C prevents generation in authoring; clone/undo cases preserve the same
 * authored data without needing step B runtime provenance.
 * Read the GLB JSON directly: reloading it would generate the very content we
 * are checking for and could conceal what was actually written.
 *
 * Contracts covered: bake-picking 2, 13, 19 (fresh, unbaked authored content;
 * exclude synthetic objects); node-identity 1, 2, 7, 10, 12 (ids/references,
 * load does not write, runtime is not an edit); plugins 3, 4 (load/teardown);
 * signals 2, 8 (keep authored signal configuration); documents-projects 3
 * (inspect the actual GLB); component-model 1, 2, 4 (keep authored components
 * and their reference representation). No contract changes or exceptions.
 */

import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene } from 'three';
import Conveyor from '../src/behaviors/Conveyor';
import { BEHAVIOR_SIGNALS_KEY } from '../src/core/behavior-runtime';
import { loadAuthoringModel } from '../src/core/editor/rv-authoring-load';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { cloneUserData } from '../src/core/editor/rv-asset-executor-merge-helpers';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { markLocalInputBytes } from '../src/core/engine/rv-script-trust';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { createTestViewer } from './helpers/create-test-viewer';
import { InPlaceTestSession } from '@rv-private/plugins/asset-editor/in-place-test-session';
import { saveDocument } from '../src/core/editor/rv-save-document';

// The real save/export path writes into an in-memory backend only for the
// stop + save case. Viewer loads and test-session lifecycle stay real.
const saveState = vi.hoisted(() => ({ backend: null as Record<string, unknown> | null }));
vi.mock('../src/core/project/project-store', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/project/project-store')>();
  return {
    ...actual,
    getProjectStore: () => saveState.backend
      ? { getBackend: () => saveState.backend, getProject: () => ({ id: 'prj_515' }) }
      : actual.getProjectStore(),
  };
});
vi.mock('../src/core/thumbnails/rv-thumbnail-write', async () =>
  (await import('./helpers/mock-thumbnail-write')).mockThumbnailWriteModule());

interface WrittenNode {
  name?: string;
  children?: number[];
  extras?: { realvirtual?: Record<string, unknown> };
}

interface WrittenGlb {
  nodes: WrittenNode[];
  scenes: WrittenNode[];
}

const AUTHORED_RECORD = {
  Name: 'Authored.LegacyReady', Type: 'PLCOutputBool', InitialValue: true,
};
const AUTHORED_SIGNAL = { Name: 'OperatorPermit', Comment: 'Authored: keep me' };
const GENERATED_BELT_ID = 'nid-515-runtime-belt';
const AUTHORED_BELT_ID = 'nid-515-authored-belt';
const AUTHORED_FOLDER_ID = 'nid-515-authored-signals';
const AUTHORED_LEAF_ID = 'nid-515-authored-permit';

function readGlb(bytes: ArrayBuffer): WrittenGlb {
  const view = new DataView(bytes);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  expect(view.getUint32(16, true)).toBe(0x4e4f534a);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, view.getUint32(12, true))));
}

function byId(glb: WrittenGlb, id: string): WrittenNode {
  const found = glb.nodes.find(node => node.extras?.realvirtual?.NodeId === id);
  expect(found, `authored node ${id} survives`).toBeDefined();
  return found!;
}

function behaviorRecords(glb: WrittenGlb): unknown[] {
  return [...glb.scenes, ...glb.nodes].flatMap(node =>
    (node.extras?.realvirtual?.[BEHAVIOR_SIGNALS_KEY] as unknown[] | undefined) ?? []);
}

function generatedLeaves(glb: WrittenGlb): WrittenNode[] {
  return glb.nodes.filter(node => Object.entries(node.extras?.realvirtual ?? {}).some(([type, data]) =>
    /^PLC(?:Input|Output)/.test(type)
    && !!data && typeof data === 'object' && (data as Record<string, unknown>).Generated === true));
}

/** One all-runtime Signals folder and one folder shared with authored content. */
function fixture(): Scene {
  const scene = new Scene();
  scene.name = 'Repro515';
  setNodeId(scene, 'nid-515-document');
  for (const authored of [false, true]) {
    const owner = new Object3D();
    owner.name = authored ? 'AuthoredConveyor' : 'RuntimeConveyor';
    owner.position.z = authored ? 2 : 0;
    owner.userData.realvirtual = { Conveyor: {}, LayoutObject: { Name: owner.name } };
    setNodeId(owner, `nid-515-${authored ? 'authored' : 'runtime'}-conveyor`);
    scene.add(owner);

    const belt = new Mesh(new BoxGeometry(2, 0.1, 0.4), new MeshBasicMaterial());
    belt.name = 'Transport-X';
    belt.userData.realvirtual = {
      Drive: { Direction: 'Virtual', TargetSpeed: 500 }, TransportSurface: {},
      ...(authored ? { Drive_Simple: {} } : {}),
    };
    setNodeId(belt, authored ? AUTHORED_BELT_ID : GENERATED_BELT_ID);
    owner.add(belt);

    const sensor = new Mesh(new BoxGeometry(0.02, 0.2, 0.4), new MeshBasicMaterial());
    sensor.name = 'Sensor-1';
    sensor.position.x = 0.9;
    sensor.userData.realvirtual = { Sensor: {} };
    setNodeId(sensor, `nid-515-${authored ? 'authored' : 'runtime'}-sensor`);
    owner.add(sensor);

    if (authored) {
      owner.userData.realvirtual[BEHAVIOR_SIGNALS_KEY] = [{ ...AUTHORED_RECORD }];
      const folder = new Object3D();
      folder.name = 'Signals';
      setNodeId(folder, AUTHORED_FOLDER_ID);
      owner.add(folder);
      const leaf = new Object3D();
      leaf.name = 'OperatorPermit';
      leaf.userData.realvirtual = { PLCOutputBool: { ...AUTHORED_SIGNAL } };
      setNodeId(leaf, AUTHORED_LEAF_ID);
      folder.add(leaf);
    }
  }
  return scene;
}

function findById(root: Object3D, id: string): Object3D {
  let found: Object3D | undefined;
  root.traverse(node => { if (node.userData.realvirtual?.NodeId === id) found = node; });
  expect(found, id).toBeDefined();
  return found!;
}

/** Inspect the LIVE tree, before any exporter can hide generation. */
function expectAuthoringTree(root: Object3D): void {
  const folders: Object3D[] = [];
  const generated: Object3D[] = [];
  const records: unknown[] = [];
  root.traverse(node => {
    if (node.name === 'Signals') folders.push(node);
    const rv = node.userData.realvirtual ?? {};
    if (Object.entries(rv).some(([type, data]) => /^PLC(?:Input|Output)/.test(type)
      && (data as Record<string, unknown>)?.Generated === true)) generated.push(node);
    records.push(...(rv[BEHAVIOR_SIGNALS_KEY] ?? []));
  });
  expect(folders.map(node => node.userData.realvirtual?.NodeId)).toEqual([AUTHORED_FOLDER_ID]);
  expect(folders[0].children.map(node => node.userData.realvirtual?.NodeId)).toEqual([AUTHORED_LEAF_ID]);
  expect(generated.map(node => node.name)).toEqual([]);
  expect(records).toEqual([AUTHORED_RECORD]);
  expect(findById(root, GENERATED_BELT_ID).userData.realvirtual).not.toHaveProperty('Drive_Simple');
  expect(findById(root, AUTHORED_BELT_ID).userData.realvirtual).toHaveProperty('Drive_Simple');
}

function disposeFixture(root: Object3D): void {
  root.traverse(node => {
    if (node instanceof Mesh) {
      node.geometry.dispose();
      for (const material of Array.isArray(node.material) ? node.material : [node.material]) material.dispose();
    }
  });
}

describe('editor save excludes Conveyor runtime products (LOP #515)', () => {
  for (const authoredFolder of [false, true]) {
    it(`keeps authored signal data through JSON clones (${authoredFolder ? 'existing' : 'newly authored'} folder)`, async () => {
      const source = fixture();
      const handle = await createTestViewer('webgl');
      const viewer = handle.viewer;
      try {
        viewer.loop.setPaused('lop-515-clone', true);
        viewer.behaviors.register('Conveyor', Conveyor);
        const joined = await loadAuthoringModel(viewer, 'lop-515-clone.glb', {
          identity: { label: 'Clone515' }, keepBaked: true,
          data: markLocalInputBytes(await objectToGlb(source)),
        });
        expect(joined.ok).toBe(true);
        const root = viewer.currentModelRoot!;
        const owner = root.getObjectByName(authoredFolder ? 'AuthoredConveyor' : 'RuntimeConveyor')!;
        // A late dispatch must also leave the authoring tree alone. Authoring
        // additions afterwards must survive, including a saved Generated flag.
        viewer.behaviors.dispatchPlaced(owner);
        expectAuthoringTree(root);
        expect(viewer.behaviors.activeCount).toBe(0);
        let folder = owner.getObjectByName('Signals');
        if (!folder) {
          folder = new Object3D();
          folder.name = 'Signals';
          setNodeId(folder, 'nid-515-new-folder');
          owner.add(folder);
        }
        const leaf = new Object3D();
        leaf.name = 'Authored';
        const authoredSignal = { Name: 'Authored', Generated: true, Status: { Value: false }, Comment: 'Keep' };
        leaf.userData.realvirtual = { PLCOutputBool: structuredClone(authoredSignal) };
        leaf.userData.rvForceable = false;
        setNodeId(leaf, 'nid-515-added-leaf');
        folder.add(leaf);
        const authoredDrive = {
          Forward: { type: 'ComponentReference', address: '#nid-515-added-leaf', componentType: 'PLCOutputBool' },
        };
        owner.userData.realvirtual.Drive_Simple = authoredDrive;
        const retained = new Object3D();
        retained.name = 'RetainedHost';
        const authoredOnHost = { Name: 'AuthoredOnHost', Status: { Value: 7 } };
        retained.userData.realvirtual = { PLCInputInt: authoredOnHost };
        setNodeId(retained, 'nid-515-retained-host');
        folder.add(retained);
        const before = JSON.stringify(root.toJSON());
        const clone = root.clone(true);
        clone.traverse(node => { node.userData = cloneUserData(node.userData); });
        const written = readGlb(await exportAssetGlb(clone, 'Clone515'));
        const writtenFolder = byId(written, authoredFolder ? AUTHORED_FOLDER_ID : 'nid-515-new-folder');
        expect(writtenFolder.children).toEqual([
          ...(authoredFolder ? [written.nodes.indexOf(byId(written, AUTHORED_LEAF_ID))] : []),
          written.nodes.indexOf(byId(written, 'nid-515-added-leaf')),
          written.nodes.indexOf(byId(written, 'nid-515-retained-host')),
        ]);
        expect(byId(written, 'nid-515-added-leaf').extras?.realvirtual?.PLCOutputBool).toEqual(authoredSignal);
        expect(byId(written, 'nid-515-added-leaf').extras).toHaveProperty('rvForceable', false);
        expect(byId(written, 'nid-515-retained-host').extras?.realvirtual).toEqual({
          NodeId: 'nid-515-retained-host', PLCInputInt: authoredOnHost,
        });
        expect(byId(written, 'nid-515-retained-host').extras).not.toHaveProperty('rvForceable');
        expect(byId(written, owner.userData.realvirtual.NodeId).extras?.realvirtual?.Drive_Simple).toEqual(authoredDrive);
        expect(behaviorRecords(written)).toEqual([AUTHORED_RECORD]);
        expect(JSON.stringify(root.toJSON())).toBe(before);
      } finally {
        handle.dispose();
        disposeFixture(source);
      }
    }, 60_000);
  }

  for (const mode of ['hmi', 'des'] as const) {
    for (const undo of [false, true]) {
      it(`preserves authored content after ${mode} binding and a fresh editor open${undo ? ', remove and undo' : ''}`, async () => {
        const source = fixture();
        const handle = await createTestViewer('webgl');
        const viewer = handle.viewer;
        let doc: AssetDocument | undefined;
        try {
          viewer.loop.setPaused('lop-515-reproduction', true);
          viewer.behaviors.register('Conveyor', Conveyor);
          const original = await objectToGlb(source);
          const baseline = readGlb(original);
          expect(generatedLeaves(baseline)).toEqual([]);
          expect(behaviorRecords(baseline)).toEqual([AUTHORED_RECORD]);
          expect(byId(baseline, GENERATED_BELT_ID).extras!.realvirtual).not.toHaveProperty('Drive_Simple');

          // HMI uses the continuous bind. DES additionally runs its real setup
          // through the kernel. Binding alone suffices: setup creates the leak.
          await viewer.loadModel('lop-515.glb', { data: markLocalInputBytes(original.slice(0)) });
          await viewer.whenSceneReady();
          expect(viewer.logicRunState).toBe('active');
          expect(viewer.behaviors.getActiveBinds().filter(bind => bind.behaviorId === 'Conveyor')).toHaveLength(2);
          if (mode === 'des') {
            expect(viewer.simulationKernel).not.toBeNull();
            viewer.simulationKernel!.setMode('des');
            expect(viewer.simulationKernel!.mode).toBe('des');
          }
          const runtimeRoot = viewer.currentModelRoot!;
          let runtimeBelt: Object3D | undefined;
          runtimeRoot.traverse(node => {
            if (node.userData.realvirtual?.NodeId === GENERATED_BELT_ID) runtimeBelt = node;
          });
          expect(runtimeBelt?.userData.realvirtual).toHaveProperty('Drive_Simple');

          // Re-read the ORIGINAL bytes, not an export/clone of the runtime
          // tree. This is the production editor authoring-load seam, including
          // its model-logic-activated event. It must be safe even after DES.
          const joined = await loadAuthoringModel(viewer, 'lop-515-editor.glb', {
            identity: { label: 'Repro515' }, keepBaked: true,
            data: markLocalInputBytes(original.slice(0)),
          });
          expect(joined.ok).toBe(true);
          const editorRoot = viewer.currentModelRoot!;
          expect(editorRoot).not.toBe(runtimeRoot);
          expect(readGlb(original)).toEqual(baseline);

          let editorBelt: Object3D | undefined;
          editorRoot.traverse(node => {
            if (node.userData.realvirtual?.NodeId === GENERATED_BELT_ID) editorBelt = node;
          });
          expectAuthoringTree(editorRoot);
          expect(viewer.behaviors.activeCount).toBe(0);
          expect(editorBelt?.userData.realvirtual).not.toHaveProperty('Drive_Simple');
          if (undo) {
            // Undo must preserve the genuinely authored Drive_Simple while the
            // other belt stays free of the code-attached runtime component.
            const authoredBelt = findById(editorRoot, AUTHORED_BELT_ID);
            doc = scratchAssetDocument(viewer, 'Repro515Undo');
            const path = viewer.registry!.getPathForNode(authoredBelt)!;
            doc.removeComponent(path, 'Drive_Simple');
            await doc.whenIdle();
            expect(authoredBelt.userData.realvirtual).not.toHaveProperty('Drive_Simple');
            await doc.undo();
            expect(authoredBelt.userData.realvirtual).toHaveProperty('Drive_Simple');
            expectAuthoringTree(editorRoot);
          }
          const beforeSave = JSON.stringify(editorBelt!.userData.realvirtual);
          const liveChildren = editorRoot.children.slice();

          // The real editor serializer, including clone, helper pruning,
          // identity/reference writing and sanitization. Never export a baked
          // runtime instance: that would discard the author's mesh sources.
          const written = readGlb(await exportAssetGlb(editorRoot, 'Repro515', undefined, undefined, {
            registry: viewer.registry,
          }));
          expect(JSON.stringify(editorBelt!.userData.realvirtual)).toBe(beforeSave);
          expect(editorRoot.children).toEqual(liveChildren);

          // Soft assertions expose all three leaks in one run, while also
          // checking preservation. Removing a whole mixed Signals folder, or
          // stripping every Drive_Simple/__BehaviorSignals, must not pass.
          expect.soft(byId(written, AUTHORED_LEAF_ID).extras?.realvirtual?.PLCOutputBool).toMatchObject(AUTHORED_SIGNAL);
          expect.soft(byId(written, AUTHORED_FOLDER_ID).children).toEqual([
            written.nodes.indexOf(byId(written, AUTHORED_LEAF_ID)),
          ]);
          expect.soft(byId(written, AUTHORED_BELT_ID).extras?.realvirtual).toHaveProperty('Drive_Simple');
          expect.soft(byId(written, GENERATED_BELT_ID).extras?.realvirtual?.Drive).toMatchObject({ TargetSpeed: 500 });
          expect.soft(written.nodes.filter(node => node.name === 'Signals').map(node => node.extras?.realvirtual?.NodeId))
            .toEqual([AUTHORED_FOLDER_ID]);
          expect.soft(generatedLeaves(written).map(node => node.name)).toEqual([]);
          expect.soft(behaviorRecords(written)).toEqual([AUTHORED_RECORD]);
          expect.soft(byId(written, GENERATED_BELT_ID).extras?.realvirtual).not.toHaveProperty('Drive_Simple');
        } finally {
          doc?.dispose();
          handle.dispose();
          disposeFixture(source);
        }
      }, 60_000);
    }
  }

  it('keeps authoring clean after HMI then DES, and after test stop + save', async () => {
    const source = fixture();
    const handle = await createTestViewer('webgl');
    const viewer = handle.viewer;
    let doc: AssetDocument | undefined;
    let session: InPlaceTestSession | undefined;
    try {
      viewer.loop.setPaused('lop-515-test-session', true);
      viewer.behaviors.register('Conveyor', Conveyor);
      const original = await objectToGlb(source);
      await viewer.loadModel('lop-515-before-editor.glb', { data: markLocalInputBytes(original.slice(0)) });
      await viewer.whenSceneReady();
      expect(viewer.behaviors.activeCount).toBe(2);
      expect(findById(viewer.currentModelRoot!, GENERATED_BELT_ID).userData.realvirtual).toHaveProperty('Drive_Simple');
      viewer.simulationKernel!.setMode('des');
      expect(viewer.simulationKernel!.mode).toBe('des');
      const joined = await loadAuthoringModel(viewer, 'lop-515-test-editor.glb', {
        identity: { label: 'Test515' }, keepBaked: true, data: markLocalInputBytes(original.slice(0)),
      });
      expect(joined.ok).toBe(true);
      expectAuthoringTree(viewer.currentModelRoot!);
      expect(viewer.behaviors.activeCount).toBe(0);
      // The editor test uses the continuous runtime recipe. Its start/stop,
      // export, blob reload, document lock and restore are all production code.
      viewer.simulationKernel!.setMode('continuous');
      doc = scratchAssetDocument(viewer, 'Test515');
      const errors: string[] = [];
      session = new InPlaceTestSession({ viewer, getDocument: () => doc!, onError: message => errors.push(message) });
      await session.start();
      expect(errors).toEqual([]);
      expect(session.state).toBe('running');
      expect(viewer.behaviors.activeCount).toBe(2);
      expect(findById(viewer.currentModelRoot!, GENERATED_BELT_ID).userData.realvirtual).toHaveProperty('Drive_Simple');
      expect(doc.lockOwner?.kind).toBe('test-run');
      expect((await saveDocument(viewer, doc)).kind).toBe('blocked');
      await session.stop();
      expect(errors).toEqual([]);
      expect(session.state).toBe('idle');
      expect(viewer.behaviors.activeCount).toBe(0);
      expect(doc.lockOwner).toBeNull();
      expectAuthoringTree(viewer.currentModelRoot!);
      const writes: Array<{ path: string; bytes: Uint8Array }> = [];
      saveState.backend = {
        kind: 'browser', id: 'fake-515', writable: true, isActive: true,
        async writeDocument(ref: string | { path: string }, bytes: Uint8Array) {
          writes.push({ path: typeof ref === 'string' ? ref : ref.path, bytes: bytes.slice() });
          return { revision: 'rev-515' };
        },
        async readDocument() { return null; },
        async readDocumentUrl() { return null; },
        async listDocuments() { return []; },
      };
      doc.renameDocument('Test515Saved');
      const saved = await saveDocument(viewer, doc);
      expect(saved.kind).toBe('saved');
      if (saved.kind !== 'saved') throw new Error(JSON.stringify(saved));
      expect(writes.map(write => write.path)).toEqual([saved.relPath]);
      const written = readGlb(writes[0].bytes.slice().buffer as ArrayBuffer);
      expect(generatedLeaves(written)).toEqual([]);
      expect(behaviorRecords(written)).toEqual([AUTHORED_RECORD]);
      expect(written.nodes.filter(node => node.name === 'Signals').map(node => node.extras?.realvirtual?.NodeId))
        .toEqual([AUTHORED_FOLDER_ID]);
      expect(byId(written, AUTHORED_FOLDER_ID).children).toEqual([written.nodes.indexOf(byId(written, AUTHORED_LEAF_ID))]);
      expect(byId(written, GENERATED_BELT_ID).extras?.realvirtual).not.toHaveProperty('Drive_Simple');
      expect(byId(written, AUTHORED_BELT_ID).extras?.realvirtual).toHaveProperty('Drive_Simple');
    } finally {
      saveState.backend = null;
      session?.abortSync();
      doc?.dispose();
      handle.dispose();
      disposeFixture(source);
    }
  }, 60_000);

});
