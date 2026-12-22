// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// @rv-requires-private: exercises the real editor.addComponent implementation.
import { afterEach, describe, expect, it } from 'vitest';
import { Group } from 'three';
import { createTestViewer, type TestViewerHandle } from '../helpers/create-test-viewer';
import { scratchAssetDocument } from '../helpers/scratch-asset-document';
import { runnerFixture } from './runner-fixture';
import type { AssetDocument } from '../../src/core/editor/rv-asset-document';
import { setActiveAssetContext } from '../../src/core/editor/active-asset-store';
import { exportAssetGlb } from '../../src/core/editor/rv-asset-glb-export';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../../src/core/hmi/editor-command-descriptors';
import { clearAllProblems } from '../../src/core/hmi/problems-store';
import { registerDesFeature } from '../../src/features/des.register';

let handle: TestViewerHandle | undefined;
let doc: AssetDocument | undefined;

afterEach(() => {
  setActiveAssetContext(null);
  doc?.dispose(); doc = undefined;
  handle?.dispose(); handle = undefined;
  clearAllProblems();
});

describe('authored DES defaults survive GLB save and load (plan-2435 phase 1)', () => {
  it('adds Station and Storage through the command and runs the reloaded defaults', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    registerDesFeature(viewer);
    viewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
    viewer.modes.setMode('editor');
    const root = new Group(); root.name = 'AuthoredLine';
    await viewer.loadModel('des-authoring-empty.glb', {
      data: await objectToGlb(root), preserveHierarchy: true, preserveAuthoringHierarchy: true,
    });
    await viewer.whenSceneReady();
    doc = scratchAssetDocument(viewer, 'AuthoredLine');
    setActiveAssetContext({ viewer, doc });
    ensureEditorCommandsRegistered();
    await commandRegistry.preload(['editor.addComponent']);
    const defaults = {
      Station: { Name: '', ProcessingTime: 5, MaxCapacity: 1, FirstPassYield: 100, MaxRetests: 1, MTBF: 0, MTTR: 600, StochasticFailures: true },
      Storage: {
        Name: '', MaxCapacity: 10, Strategy: 'FIFO', AutoRelease: false, AutoReleaseDelay: 0,
        SlotColumns: 0, SlotLevels: 1, SlotSides: 1, SlotPitchX: 1000, SlotPitchY: 800,
        SlotSideSpacing: 0, SlotOriginX: 0, SlotOriginY: 0, SlotOriginZ: 0,
      },
    };
    for (const type of ['Station', 'Storage'] as const) {
      const path = await doc.createEmptyNode(null, type);
      expect(await commandRegistry.execute('editor.addComponent', { path, type, propsJson: null }, {
        origin: 'ui', viewer,
      })).toMatchObject({ ok: true });
      expect(viewer.registry!.getNode(path)!.userData.realvirtual[type]).toEqual(defaults[type]);
    }
    await doc.whenIdle();
    const saved = await exportAssetGlb(viewer.currentModelRoot!, 'AuthoredLine', null, null, {
      registry: viewer.registry,
    });
    setActiveAssetContext(null);
    doc.dispose(); doc = undefined;
    await viewer.loadModel('des-authoring-saved.glb', {
      data: saved, preserveHierarchy: true, preserveAuthoringHierarchy: true,
    });
    await viewer.whenSceneReady();
    const reloaded = viewer.currentModelRoot!;
    for (const type of ['Station', 'Storage'] as const) {
      expect(reloaded.getObjectByName(type)?.userData.realvirtual?.[type]).toEqual(defaults[type]);
    }

    // The fixture uses the real DES binding and transfer backend; only the test graph is wired here.
    const sinkNode = new Group(); sinkNode.name = 'Sink';
    sinkNode.userData.realvirtual = { Sink: {} };
    reloaded.add(sinkNode);
    const f = runnerFixture(reloaded);
    const [station, storage, sink] = ['Station', 'Storage', 'Sink'].map(name =>
      f.components.find(component => component.node.name === name)!);
    expect(f.components).toHaveLength(3);
    expect(station.MaxCapacity).toBe(1);
    expect(storage.MaxCapacity).toBe(10);
    station.nextComponents = [storage]; storage.previousComponents = [station];
    storage.nextComponents = [sink]; sink.previousComponents = [storage];
    f.runner.start([], { root: reloaded, host: f.host });
    expect(station.acceptMU(f.runner.createMU())).toBe(true);
    f.manager.processAnimated(4);
    expect(station.currentLoad).toBe(1);
    expect(sink.totalProcessed).toBe(0);
    f.manager.processAnimated(1);
    expect(f.manager.currentTime).toBe(5);
    expect(station.totalProcessed).toBe(1);
    expect(storage.totalProcessed).toBe(1);
    expect(sink.totalProcessed).toBe(1);
    expect(station.currentLoad).toBe(0);
    expect(storage.currentLoad).toBe(0);
  }, 60_000);

  it('preserves an unknown stored Storage strategy through an unrelated edit and GLB reload', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    registerDesFeature(viewer);
    viewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
    viewer.modes.setMode('editor');
    const root = new Group(); root.name = 'LegacyLine';
    const storageNode = new Group(); storageNode.name = 'Storage';
    // Author the legacy value in the input GLB: commands refuse unknown enum values.
    storageNode.userData.realvirtual = { Storage: { Strategy: 'LegacyStrategy', MaxCapacity: 10 } };
    root.add(storageNode);
    await viewer.loadModel('des-authoring-legacy.glb', {
      data: await objectToGlb(root), preserveHierarchy: true, preserveAuthoringHierarchy: true,
    });
    await viewer.whenSceneReady();
    doc = scratchAssetDocument(viewer, 'LegacyLine');
    setActiveAssetContext({ viewer, doc });
    ensureEditorCommandsRegistered();
    await commandRegistry.preload(['editor.setField']);
    const loadedStorage = viewer.currentModelRoot!.getObjectByName('Storage')!;
    const path = viewer.registry!.getPathForNode(loadedStorage)!;
    expect(loadedStorage.userData.realvirtual.Storage).toEqual({ Strategy: 'LegacyStrategy', MaxCapacity: 10 });
    const historyBefore = doc.getSnapshot().opCount;
    expect(await commandRegistry.execute('editor.setField', {
      path, componentType: 'Storage', fieldName: 'MaxCapacity', valueJson: '12',
    }, { origin: 'ui', viewer })).toMatchObject({ ok: true });
    await doc.whenIdle();
    expect(doc.getSnapshot().opCount).toBe(historyBefore + 1);
    expect(loadedStorage.userData.realvirtual.Storage).toEqual({ Strategy: 'LegacyStrategy', MaxCapacity: 12 });

    const saved = await exportAssetGlb(viewer.currentModelRoot!, 'LegacyLine', null, null, {
      registry: viewer.registry,
    });
    setActiveAssetContext(null);
    doc.dispose(); doc = undefined;
    handle.dispose(); handle = undefined;

    handle = await createTestViewer('webgl', { desRunner: false });
    const freshViewer = handle.viewer;
    registerDesFeature(freshViewer);
    freshViewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
    freshViewer.modes.setMode('editor');
    await freshViewer.loadModel('des-authoring-legacy-saved.glb', {
      data: saved, preserveHierarchy: true, preserveAuthoringHierarchy: true,
    });
    await freshViewer.whenSceneReady();
    const reloaded = freshViewer.currentModelRoot!;
    const reloadedStorage = reloaded.getObjectByName('Storage')!;
    expect(reloadedStorage.userData.realvirtual.Storage).toEqual({ Strategy: 'LegacyStrategy', MaxCapacity: 12 });

    // DES applies the enum fallback to its runtime copy without rewriting stored data.
    const f = runnerFixture(reloaded);
    const storage = f.components.find(component => component.node === reloadedStorage)!;
    expect(storage.self.prop.Strategy).toBe('FIFO');
    expect(storage.MaxCapacity).toBe(12);
    expect(reloadedStorage.userData.realvirtual.Storage.Strategy).toBe('LegacyStrategy');

    doc = scratchAssetDocument(freshViewer, 'LegacyLine');
    setActiveAssetContext({ viewer: freshViewer, doc });
    const reloadedPath = freshViewer.registry!.getPathForNode(reloadedStorage)!;
    const strategyArgs = { path: reloadedPath, componentType: 'Storage', fieldName: 'Strategy' };
    const historyBeforeRefusal = doc.getSnapshot().opCount;
    expect(await commandRegistry.execute('editor.setField', {
      ...strategyArgs, valueJson: JSON.stringify('AnotherUnknownStrategy'),
    }, { origin: 'ui', viewer: freshViewer })).toMatchObject({
      ok: false, reason: 'Expected a schema enum value',
    });
    expect(doc.getSnapshot().opCount).toBe(historyBeforeRefusal);
    expect(reloadedStorage.userData.realvirtual.Storage).toEqual({ Strategy: 'LegacyStrategy', MaxCapacity: 12 });
    expect(await commandRegistry.execute('editor.setField', {
      ...strategyArgs, valueJson: JSON.stringify('LIFO'),
    }, { origin: 'ui', viewer: freshViewer })).toMatchObject({ ok: true });
    await doc.whenIdle();
    expect(reloadedStorage.userData.realvirtual.Storage).toEqual({ Strategy: 'LIFO', MaxCapacity: 12 });
  });
});
