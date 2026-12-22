// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { setActiveAssetContext, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { RVLamp } from '../src/core/engine/rv-lamp';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { componentExtrasOf } from '../src/core/engine/rv-runtime-clone';
import { slotCommand } from '../src/core/engine/rv-slot-io';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { bootRealLoaderViewer, dataUrlOf, documentBytes, jsonNodes, type Booted } from './helpers/nested-placement-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

const layout = 'scenes/Lamps.glb';
const previous = getSceneStore();
let h: Booted['h'];
let overlay: RvExtrasEditorPlugin;
let store: SceneStore | undefined;
let project: ReturnType<typeof installFakeDocumentProject> | undefined;
let doc: ReturnType<typeof scratchAssetDocument> | undefined;

async function asset(bound = false) {
  const root = new Group();
  root.name = 'Unit';
  const lens = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ color: 0xc1121c }));
  lens.name = 'Beacon';
  lens.userData.realvirtual = { Lamp: {
    Intensity: 2, LampOn: false,
    ...(bound ? { SignalLampOn: { type: 'ComponentReference', address: '#control', componentType: 'realvirtual.PLCOutputBool' } } : {}),
  } };
  setNodeId(lens, 'lens');
  root.add(lens);
  if (bound) {
    const signal = new Object3D();
    signal.name = 'Control';
    signal.userData.realvirtual = { PLCOutputBool: { Name: 'Control', Status: { Value: false } } };
    setNodeId(signal, 'control');
    root.add(signal);
  }
  return objectToGlb(root);
}

beforeEach(async () => {
  await __clearDraftStoresForTests();
  ensureComponentCommandsRegistered();
  ({ h } = await bootRealLoaderViewer());
  overlay = new RvExtrasEditorPlugin();
  h.viewer.use(overlay);
});

afterEach(() => {
  setActiveAssetContext(null);
  doc?.dispose();
  doc = undefined;
  store?.dispose();
  store = undefined;
  setSceneStore(previous as SceneStore);
  project?.restore();
  project = undefined;
  setOpenDocumentBase(null);
  h.dispose();
});

function beacon(placement?: string) {
  const { currentModelRoot, registry } = h.viewer;
  const root = placement ? currentModelRoot!.getObjectByName(placement)! : currentModelRoot!;
  const node = root.getObjectByName('Beacon') as Mesh;
  const path = registry!.getPathForNode(node)!;
  const lamp = registry!.getComponentsAt(path).find(([type]) => type === 'Lamp')![1] as RVLamp;
  expect(lamp).toBeInstanceOf(RVLamp);
  return { path, lamp, node, material: node.material as MeshStandardMaterial };
}

async function edit(path: string, fields: Record<string, unknown>) {
  const result = await commandRegistry.execute('component.setFields', {
    path, type: 'Lamp', props: JSON.stringify(fields),
  }, { viewer: h.viewer, origin: 'mcp' });
  expect(result).toMatchObject({ ok: true, value: { applied: fields, rejected: [] } });
}

function checkPlacement(name: string, intensity: number, on: boolean) {
  const { path, lamp, material } = beacon(name);
  overlay.selectNode(path, 'api');
  // The editable ComponentSection reads componentExtrasOf(selectedNode).
  const selected = overlay.getSnapshot().selectedNode!;
  expect.soft(componentExtrasOf(selected)?.Lamp).toMatchObject({ LampOn: on, Intensity: intensity });
  expect.soft(lamp.Intensity).toBe(intensity);
  expect.soft(lamp.LampOn).toBe(on);
  expect.soft(lamp.isLit()).toBe(on);
  expect.soft(material.emissiveIntensity).toBe(on ? intensity : 0);
}

it('edits one placed Lamp, updates a lit lens, undoes both fields together and reopens by address', async () => {
  const viewer = h.viewer;
  viewer.modes.register({ id: 'planner', label: 'Planner' });
  const url = dataUrlOf(await asset());
  const data = await documentBytes(['Left', 'Right'].map((name, i) => ({
    name, id: 'ref-' + i, assetId: 'cat:lamp', url, pos: [i * 3, 0, 0] as [number, number, number],
  })));
  project = installFakeDocumentProject({
    documents: [{ id: 'doc_lamps', name: 'Lamps', path: layout, section: 'scenes' } as never],
    files: { [layout]: new Uint8Array(data) },
  });
  store = new SceneStore(viewer);
  setSceneStore(store);
  await store.openDocument('doc_lamps', { updateUrl: false });
  await viewer.whenSceneReady();
  await viewer.modes.setModeAsync('planner');
  expect(viewer.modes.activeMode).toBe('planner');
  const { path } = beacon('Left');
  checkPlacement('Left', 2, false);
  checkPlacement('Right', 2, false);
  const fields = { LampOn: true, Intensity: 0.5 };
  const before = store.document.ops.length;
  await edit(path, fields);
  expect(store.document.ops).toHaveLength(before + 1);
  expect(overlay.getSnapshot().overlay?.nodes[path]?.Lamp).toMatchObject(fields);
  checkPlacement('Left', 0.5, true);
  checkPlacement('Right', 2, false);
  await store.document.undo();
  checkPlacement('Left', 2, false);
  checkPlacement('Right', 2, false);
  await store.document.redo();
  checkPlacement('Left', 0.5, true);
  checkPlacement('Right', 2, false);
  expect(await store.save()).toBe('saved');
  const nodes = jsonNodes(project.files.get(layout)!);
  const overrides = (name: string) => {
    const extras = nodes.find(n => n.name === name)!.extras as { realvirtual: Record<string, unknown> };
    return extras.realvirtual.AssetOverrides;
  };
  expect(overrides('Left')).toEqual({ byAddress: { '#lens': { Lamp: fields } } });
  expect(overrides('Right')).toBeUndefined();
  const old = beacon('Left').lamp;
  await store.openDocument('doc_lamps', { updateUrl: false });
  await viewer.whenSceneReady();
  expect(beacon('Left').lamp).not.toBe(old);
  checkPlacement('Left', 0.5, true);
  checkPlacement('Right', 2, false);
});

async function editor(bound = false) {
  const viewer = h.viewer;
  viewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
  await viewer.modes.setModeAsync('editor');
  expect(viewer.modes.activeMode).toBe('editor');
  await viewer.loadModel('unit.glb', {
    data: await asset(bound), preserveHierarchy: true, preserveAuthoringHierarchy: true, selfContained: true,
  });
  await viewer.whenSceneReady();
  doc = scratchAssetDocument(viewer);
  setActiveAssetContext({ viewer, doc });
  return beacon();
}

it('asset editor turns an unbound Lamp on through the editor document', async () => {
  const { path, lamp, material } = await editor();
  expect(material.emissiveIntensity).toBe(0);
  await edit(path, { LampOn: true });
  expect(lamp.LampOn).toBe(true);
  expect(material.emissiveIntensity).toBe(2);
  expect(material.emissive.getHex()).toBe(0xc1121c);
  await doc!.undo();
  expect(material.emissiveIntensity).toBe(0);
});

it('a bound output wins over LampOn, including after reset', async () => {
  const { path, lamp, material } = await editor(true);
  expect(lamp.SignalLampOn).toBeTruthy();
  await edit(path, { LampOn: true });
  expect(lamp.LampOn).toBe(false);
  expect(material.emissiveIntensity).toBe(0);
  h.viewer.signalStore!.createWriter('lamp-test', 'debug').setByPath(lamp.SignalLampOn!, true);
  await edit(path, { LampOn: false, Intensity: 0.5 });
  expect(material.emissiveIntensity).toBe(0.5);
  h.viewer.resetSimulation();
  expect(lamp.LampOn).toBe(true);
  expect(material.emissiveIntensity).toBe(0.5);
});

it('a directly commanded slot survives a field write and reset', async () => {
  const { path, lamp, material } = await editor();
  slotCommand(lamp, 'SignalLampOn', true);
  expect(material.emissiveIntensity).toBe(2);
  await edit(path, { Intensity: 0.5 });
  expect(material.emissiveIntensity).toBe(0.5);
  h.viewer.resetSimulation();
  expect(lamp.isLit()).toBe(true);
  expect(material.emissiveIntensity).toBe(0.5);
});
