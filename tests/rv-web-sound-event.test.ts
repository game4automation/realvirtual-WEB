// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Scene } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { applySchema, getCapabilities, getRegisteredFactories, getSignalSlotFields, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { RVWebSoundEvent } from '../src/core/engine/rv-web-sound-event';
import { disposeComponentsInSubtree, loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { lazyCoreComponentFeatures } from '../src/core/engine/rv-lazy-core-components';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { defineWebSoundEventFeature, WEB_SOUND_EVENT_FEATURE } from '../src/features/web-sound-event.register';
import { SoundSystemPlugin } from '../src/plugins/sound-system-plugin';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { loadAuthoringModel } from '../src/core/editor/rv-authoring-load';
import { getFieldUnit } from '../src/core/hmi/rv-inspector-helpers';
import { bareStringReferenceRefusal } from '../src/core/hmi/rv-reference-field';
import { getProblems, resetProblemsForTests, WEB_SOUND_EVENT_NO_SIGNAL_CODE } from '../src/core/hmi/problems-store';
import { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { codesOf } from './helpers/problem-code-classification';
import { makeOuter } from './helpers/nested-placement-fixture';
import { INLINE_SCHEMA_BASELINE } from './fixtures/inline-schemas-baseline';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setSoundEnabled } from '../src/core/hmi/sound-settings-store';
import { disposePlacedRoot } from '../src/core/engine/rv-placement-integrate';
import { getAssetReference } from '../src/core/engine/rv-asset-reference';

const UNITY_SIGNAL = {
  type: 'ComponentReference', path: 'Signals/Pulse',
  componentType: 'realvirtual.PLCOutputBool', componentIndex: 0,
};

/** Raw Unity-style extras: no NodeIds or addresses, qualified type and component index. */
async function fixture(extras: Record<string, unknown> = { Signal: UNITY_SIGNAL }): Promise<ArrayBuffer> {
  // Unity exports an authored root node inside the glTF scene container.
  // Keep that node in placements too: the container itself is replaced there.
  const scene = new Group();
  scene.name = 'Cell';
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
  mesh.name = 'Body';
  scene.add(mesh);
  const signals = new Group(); signals.name = 'Signals'; scene.add(signals);
  const pulse = new Object3D(); pulse.name = 'Pulse'; signals.add(pulse);
  pulse.userData.realvirtual = { PLCOutputBool: { Name: 'Pulse', Status: { Value: false } } };
  const event = new Object3D(); event.name = 'Event'; scene.add(event);
  event.userData.realvirtual = { WebSoundEvent: extras };
  return await new GLTFExporter().parseAsync(scene, { binary: true }) as ArrayBuffer;
}

function eventIn(result: Pick<LoadResult, 'root' | 'registry'>): RVWebSoundEvent {
  const node = result.root.getObjectByName('Event')!;
  expect(node, 'event node survives the bake without geometry').toBeTruthy();
  const path = result.registry.getPathForNode(node)!;
  const entry = result.registry.getComponentsAt(path)?.find(([type]) => type === 'WebSoundEvent');
  expect(entry).toBeDefined();
  return entry![1] as unknown as RVWebSoundEvent;
}

function featureLoader() {
  const plugin = new SoundSystemPlugin();
  featurePlugins.push(plugin);
  const viewer = { getPlugin: (id: string) => id === plugin.id ? plugin : undefined } as unknown as RVViewer;
  const features = new FeatureLoader(viewer);
  defineWebSoundEventFeature(features);
  return { features, plugin };
}

const loads: LoadResult[] = [];
const featurePlugins: SoundSystemPlugin[] = [];
let handle: TestViewerHandle | null = null;
let embed: RVEmbedViewer | null = null;
const urls: string[] = [];
afterEach(() => {
  setSoundEnabled(false);
  for (const plugin of featurePlugins.splice(0)) plugin.dispose();
  handle?.dispose(); handle = null;
  embed?.dispose(); embed = null;
  for (const result of loads.splice(0)) disposeComponentsInSubtree(result.registry, result.root);
  for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  resetProblemsForTests();
});

describe('WebSoundEvent schema and configuration', () => {
  it('matches the baseline, declares the PLCOutputBool slot and simulation seconds', () => {
    expect(loadSchemaFromSpec('WebSoundEvent')).toEqual(INLINE_SCHEMA_BASELINE.WebSoundEvent);
    expect(getSignalSlotFields('WebSoundEvent')).toEqual([{ field: 'Signal', signal: 'PLCOutputBool', direction: 'plcOutput' }]);
    expect(getFieldUnit('WebSoundEvent', 'MinInterval')).toBe('s');
    expect(bareStringReferenceRefusal('WebSoundEvent', 'Signal', 'Signals/Pulse')).not.toBeNull();
    expect(getRegisteredFactories().get('WebSoundEvent')?.schema).toBe(RVWebSoundEvent.schema);
  });

  it('missing fields keep defaults and string enums preserve their wire values', () => {
    const c = new RVWebSoundEvent(new Object3D());
    applySchema(c as unknown as Record<string, unknown>, RVWebSoundEvent.schema, {});
    expect([c.Signal, c.edge, c.sound, c.volume, c.minInterval, c.render])
      .toEqual([null, 'Rising', 'Cut', 1, 0.05, 'Auto']);
    applySchema(c as unknown as Record<string, unknown>, RVWebSoundEvent.schema,
      { Edge: 'Both', Sound: 'Valve', Render: 'Synth' });
    expect([c.edge, c.sound, c.render]).toEqual(['Both', 'Valve', 'Synth']);
  });

  it('clamps numbers and defaults absent, non-finite and unknown values', () => {
    const c = new RVWebSoundEvent(new Object3D());
    c.Volume = 2; c.MinInterval = -1;
    expect([c.volume, c.minInterval]).toEqual([1, 0]);
    c.Volume = -2; c.MinInterval = 2;
    expect([c.volume, c.minInterval]).toEqual([0, 2]);
    for (const value of [undefined, null, NaN, Infinity]) {
      Object.assign(c, { Volume: value, MinInterval: value });
      expect([c.volume, c.minInterval]).toEqual([1, 0.05]);
    }
    Object.assign(c, { Edge: 'unknown', Sound: 'unknown', Render: 'unknown' });
    expect([c.edge, c.sound, c.render]).toEqual(['Rising', 'Cut', 'Auto']);
  });

  it('claims its node without geometry, picking or a chunk boundary (bake-picking 6)', () => {
    expect(getCapabilities('WebSoundEvent')).toMatchObject({
      authorable: true, claimsNode: true, pick: 'none', bake: 'merge',
    });
  });
});

describe('WebSoundEvent Unity import and web save fixtures (R2-6)', () => {
  it('a: migrates the unmodified Unity path reference through the loader, with missing-field defaults', async () => {
    const bytes = await fixture();
    const before = new Uint8Array(bytes).slice();
    const { features, plugin } = featureLoader();
    const result = await loadBakedGLB('unity-event.glb', new Scene(), { data: bytes, features });
    loads.push(result);
    const c = eventIn(result);
    expect(c.active).toBe(true);
    expect(c.signalAddress).toBe(result.registry.getPathForNode(result.root.getObjectByName('Pulse')!));
    expect([c.edge, c.sound, c.volume, c.minInterval, c.render]).toEqual(['Rising', 'Cut', 1, 0.05, 'Auto']);
    const raw = c.node.userData.realvirtual.WebSoundEvent.Signal;
    expect(raw).toEqual(UNITY_SIGNAL); // migration lives in the file identity record
    expect(result.registry.readStoredRef(c.node, raw)).toMatchObject({
      status: 'resolved', via: 'migrated', address: `#${identityIdOf(result.root.getObjectByName('Pulse')!)}`,
    });
    expect(new Uint8Array(bytes)).toEqual(before);
    expect(features.isActive(WEB_SOUND_EVENT_FEATURE)).toBe(true);
    expect(plugin.webSoundEventWiring).toBeTypeOf('function');
    expect(plugin.loaded).toBe(false);
  });

  it('b: web save writes only an address and reload resolves it with string enums', async () => {
    const { features } = featureLoader();
    const result = await loadGLB('event-editor.glb', new Scene(), {
      data: await fixture({ Signal: UNITY_SIGNAL, Edge: 'Falling', Sound: 'Beep', Volume: 0.4, MinInterval: 0.2, Render: 'Synth' }),
      preserveHierarchy: true, features,
    });
    loads.push(result);
    const targetId = identityIdOf(result.root.getObjectByName('Pulse')!);
    const saved = await exportAssetGlb(result.root, undefined, undefined, undefined, { registry: result.registry });
    const parsed = await new GLTFLoader().parseAsync(saved, '');
    const written = parsed.scene.getObjectByName('Event')!.userData.realvirtual.WebSoundEvent.Signal;
    expect(written).toEqual({
      type: 'ComponentReference', address: `#${targetId}`,
      componentType: 'realvirtual.PLCOutputBool', componentIndex: 0,
    });
    const reloaded = await loadBakedGLB('web-event.glb', new Scene(), { data: saved, features });
    loads.push(reloaded);
    const c = eventIn(reloaded);
    expect(c.active).toBe(true);
    expect([c.edge, c.sound, c.volume, c.minInterval, c.render]).toEqual(['Falling', 'Beep', 0.4, 0.2, 'Synth']);
    expect(reloaded.registry.readStoredRef(c.node, c.node.userData.realvirtual.WebSoundEvent.Signal))
      .toMatchObject({ status: 'resolved', via: 'address', address: `#${targetId}` });
  });

  it('keeps an unresolved stored path silent, without a suffix fallback', async () => {
    const { features } = featureLoader();
    const result = await loadBakedGLB('missing-event.glb', new Scene(), {
      data: await fixture({ Signal: { ...UNITY_SIGNAL, path: 'Wrong/Pulse' } }), features,
    });
    loads.push(result);
    expect(eventIn(result).signalAddress).toBeNull();
    expect(getProblems().some(p => p.code === WEB_SOUND_EVENT_NO_SIGNAL_CODE)).toBe(true);
  });

  it('clears its problem on rebind and disposal', async () => {
    const { features } = featureLoader();
    const result = await loadBakedGLB('unbound-event.glb', new Scene(), { data: await fixture({}), features });
    loads.push(result);
    const c = eventIn(result);
    const problems = () => getProblems().filter(p => p.code === WEB_SOUND_EVENT_NO_SIGNAL_CODE);
    expect(problems()).toHaveLength(1);
    c.Signal = result.registry.getPathForNode(result.root.getObjectByName('Pulse')!);
    c.reapplyConfig();
    expect(c.active).toBe(true);
    expect(problems()).toEqual([]);
    c.Signal = null;
    c.reapplyConfig();
    expect(problems()).toHaveLength(1);
    c.dispose();
    expect(problems()).toEqual([]);
  });
});

describe('WebSoundEvent activation entry points', () => {
  it('declares from withCoreFeatures with core origin and activates on the main model', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    const plugin = new SoundSystemPlugin(); viewer.use(plugin, 'core');
    expect(viewer.features.isDeclared(WEB_SOUND_EVENT_FEATURE)).toBe(true);
    expect(viewer.features.isActive(WEB_SOUND_EVENT_FEATURE)).toBe(false);
    expect(viewer.features.statuses().find(f => f.id === WEB_SOUND_EVENT_FEATURE)?.origin).toBe('core');
    await viewer.loadModel('event-main.glb', { data: await fixture() });
    expect(viewer.features.isActive(WEB_SOUND_EVENT_FEATURE)).toBe(true);
    const component = eventIn({ root: viewer.currentModelRoot!, registry: viewer.registry! });
    expect(component.active).toBe(true);
    expect(plugin.events).toEqual([component]);
    expect(plugin.sceneStore.getSnapshot().count).toBe(1);
    expect(plugin.webSoundEventWiring).toBeTypeOf('function');
    expect(plugin.loaded).toBe(false);
  });

  it('activates when the component exists only in a deferred placement', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const plugin = new SoundSystemPlugin(); handle.viewer.use(plugin, 'core');
    const url = URL.createObjectURL(new Blob([await fixture()], { type: 'model/gltf-binary' })); urls.push(url);
    const layout = makeOuter('Layout', [{ name: 'Cell_1', id: 'event-placement', url, planner: true, assetId: 'cat:event' }]);
    const bytes = await new GLTFExporter().parseAsync(layout, { binary: true }) as ArrayBuffer;
    await handle.viewer.loadModel('layout.glb', { data: bytes });
    await handle.viewer.whenSceneReady();
    expect(handle.viewer.placements.progress.missing).toBe(0);
    expect(handle.viewer.features.isActive(WEB_SOUND_EVENT_FEATURE)).toBe(true);
    const component = eventIn({ root: handle.viewer.currentModelRoot!, registry: handle.viewer.registry! });
    const pulse = handle.viewer.currentModelRoot!.getObjectByName('Pulse')!;
    expect(component.signalAddress).toBe(handle.viewer.registry!.getPathForNode(pulse));
    expect(component.active).toBe(true);
    const store = handle.viewer.signalStore!;
    const name = store.exactNameForPath(component.signalAddress!)!;
    const baseline = store.listenerCount(name);
    setSoundEnabled(true);
    expect(store.listenerCount(name)).toBe(baseline + 1);
    let placement = component.node;
    while (placement.parent && !getAssetReference(placement)) placement = placement.parent;
    expect(getAssetReference(placement)).not.toBeNull();
    disposePlacedRoot(handle.viewer, placement);
    expect(store.listenerCount(name)).toBe(baseline);
    expect(plugin.events).toEqual([]);
    expect(plugin.sceneStore.getSnapshot().count).toBe(0);
  });

  it('editor delete, undo and redo release and restore exactly one event subscription', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    const plugin = new SoundSystemPlugin(); viewer.use(plugin, 'core');
    const joined = await loadAuthoringModel(viewer, 'editor-event-lifecycle.glb', {
      data: await fixture(), identity: { label: 'Event lifecycle' }, keepBaked: false,
    });
    expect(joined.ok).toBe(true);
    const component = eventIn({ root: viewer.currentModelRoot!, registry: viewer.registry! });
    const store = viewer.signalStore!;
    const name = store.exactNameForPath(component.signalAddress!)!;
    const path = viewer.registry!.getPathForNode(component.node)!;
    const baseline = store.listenerCount(name);
    setSoundEnabled(true);
    expect(store.listenerCount(name)).toBe(baseline + 1);
    const doc = scratchAssetDocument(viewer, 'Event lifecycle');
    try {
      await doc.deleteNodes([path]);
      expect(store.listenerCount(name)).toBe(baseline);
      expect(plugin.events).toEqual([]);
      for (let cycle = 0; cycle < 3; cycle++) {
        await doc.undo();
        expect(plugin.events).toEqual([component]);
        expect(component.active).toBe(true);
        expect(component.signalStore).toBe(store);
        expect(store.listenerCount(name)).toBe(baseline + 1);
        await doc.redo();
        expect(plugin.events).toEqual([]);
        expect(store.listenerCount(name)).toBe(baseline);
      }
    } finally { doc.dispose(); }
  });

  it('activates on the editor document authoring path', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    expect(handle.viewer.features.isActive(WEB_SOUND_EVENT_FEATURE)).toBe(false);
    const joined = await loadAuthoringModel(handle.viewer, 'editor-document.glb', {
      data: await fixture(), identity: { label: 'Event fixture' }, keepBaked: false,
    });
    expect(joined).toMatchObject({ ok: true, placementsReady: true });
    expect(handle.viewer.features.isActive(WEB_SOUND_EVENT_FEATURE)).toBe(true);
    expect(eventIn({ root: handle.viewer.currentModelRoot!, registry: handle.viewer.registry! }).active).toBe(true);
  });

  it('loads through the embed facade using its lazy core component path', async () => {
    expect(lazyCoreComponentFeatures.pendingComponentTriggerTypes().has('WebSoundEvent')).toBe(true);
    embed = new RVEmbedViewer({ width: 320, height: 200 });
    const result = await embed.loadModel('embed-event.glb', await fixture());
    expect(lazyCoreComponentFeatures.pendingComponentTriggerTypes().has('WebSoundEvent')).toBe(false);
    expect(eventIn(result).active).toBe(true);
  });

  it('includes the problem in problems-clear-per-load and clears a real unbound component on model change', async () => {
    expect(codesOf('clear-model')).toContain(WEB_SOUND_EVENT_NO_SIGNAL_CODE);
    handle = await createTestViewer('webgl', { desRunner: false });
    await handle.viewer.loadModel('unbound.glb', { data: await fixture({}) });
    expect(getProblems().filter(p => p.code === WEB_SOUND_EVENT_NO_SIGNAL_CODE)).toHaveLength(1);
    handle.viewer.clearModel();
    expect(getProblems().filter(p => p.code === WEB_SOUND_EVENT_NO_SIGNAL_CODE)).toEqual([]);
  });
});
