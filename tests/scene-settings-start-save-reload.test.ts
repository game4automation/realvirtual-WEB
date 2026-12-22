// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { START_SHARING_VALUES, sceneSettingsStartFixture, startSettingsBlock, reloadStartSettings, arrayBuffer } from './helpers/scene-settings-start-fixture';
import { getSceneSettings, mergeSceneSettingsBlock } from '../src/core/engine/rv-asset-reference';
import { editsBeyondAuthoredTree, materialise, rootComponentsBeforeOps } from '../src/core/hmi/scene/rv-scene-edits';
import { bakeIntoGlb } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { readSceneSettingsFromScene } from '../src/core/hmi/scene/rv-scene-glb-read';
import { projectedOps } from '../src/core/ops/rv-document-projection';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { loadAssetGlbExporter } from '../src/core/editor/rv-asset-glb-export-loader';
import { saveDocumentDraft, loadDocumentDraft, clearDocumentDraft, rootFrame } from '../src/core/ops/rv-document-drafts';
import { putBlob, getBlob, deleteBlob, sha256OfBlob } from '../src/core/storage/rv-opfs-blobs';
import { createTestViewer } from './helpers/create-test-viewer';
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async (original) => {
  const actual = await original<typeof import('../src/core/hmi/scene/rv-scene-glb-io')>();
  return { ...actual, resolveSceneOpen: vi.fn(actual.resolveSceneOpen) };
});
import * as sceneGlbIo from '../src/core/hmi/scene/rv-scene-glb-io';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { makeDraftScene, type RvScene } from '../src/core/hmi/scene/rv-scene-types';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { SCENE_SETTINGS_PATCH_COMMAND, ensureSceneSettingsCommandsRegistered } from '../src/core/hmi/scene-settings-commands';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { sceneSettingsPredecessor } from '../src/core/hmi/scene/rv-scene-settings-predecessor';
import { Group } from 'three';

describe('SceneSettings start/sharing persistence (plan-2563 R2-2)', () => {
  beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']); });
  afterEach(() => vi.unstubAllGlobals());
  it('round trips every field through the block reader/writer and both bake paths', async () => {
    const f = await sceneSettingsStartFixture();
    expect(await f.patch(START_SHARING_VALUES)).toMatchObject({ ok: true });
    expect(f.store.document.opCount).toBe(1);
    const edits = materialise(f.store.document.ops);
    const fast = await f.bake();
    const reloaded = (await reloadStartSettings(fast)).root;
    expect(getSceneSettings(reloaded)).toMatchObject(START_SHARING_VALUES);
    expect(readSceneSettingsFromScene(reloaded)).toMatchObject(START_SHARING_VALUES);
    // Force full exporter path with one added node; the file-level writer is shared.
    edits.addedNodes.push({ nodePath: 'Plant/Added', spec: { parentPath: 'Plant', name: 'Added',
      position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: {} } });
    const full = await bakeIntoGlb(f.bytes, edits, { locate: () => null }, { settings: { gridSizeMm: 250 } });
    expect(getSceneSettings((await reloadStartSettings(full.glb)).root)).toMatchObject(START_SHARING_VALUES);
    expect(startSettingsBlock(full.glb)).toMatchObject({ ...START_SHARING_VALUES, gridSizeMm: 250 });
    const block = mergeSceneSettingsBlock({ Future: { keep: true } }, START_SHARING_VALUES);
    expect(block).toEqual({ ...START_SHARING_VALUES, Future: { keep: true } });
    expect(mergeSceneSettingsBlock(block, {})).toEqual({ Future: { keep: true } });
  });

  it('reconstructs the basis after editor handback and preserves legacy blocks verbatim', async () => {
    const f = await sceneSettingsStartFixture();
    // The untouched bake: only plan-2523's legacy grid save default, no start/sharing field.
    const baseline = startSettingsBlock(await f.bake());
    const legacy = { Enabled: true, Mode: 'hmi', Future: { preserve: [1, 2] } };
    (f.viewer.currentModelRoot!.userData.realvirtual ??= {}).WebStartLayout = structuredClone(legacy);
    await f.patch(START_SHARING_VALUES);
    const exporter = await loadAssetGlbExporter();
    const exported = new Uint8Array(await exporter.exportAssetGlb(f.viewer.currentModelRoot!, 'Plant'));
    const basis = rootComponentsBeforeOps(f.store.document.ops);
    const undone = await bakeIntoGlb(exported, materialise([]), { locate: () => null }, { rootComponentBase: basis });
    expect(startSettingsBlock(undone.glb)).toBeUndefined();
    expect((await reloadStartSettings(exported)).root.userData.realvirtual.WebStartLayout).toEqual(legacy);
    await f.handback(exported);
    await f.store.document.undo();
    // Undo restores exactly the untouched bake (plan-2523 keeps its legacy grid default there).
    expect(startSettingsBlock(await f.bake())).toEqual(baseline);
    for (const field of f.fields) expect(baseline ?? {}).not.toHaveProperty(field);
    // A second handback now has an empty op log and an absent start block.
    const undoneExport = new Uint8Array(await exporter.exportAssetGlb(f.viewer.currentModelRoot!, 'Plant'));
    await f.handback(undoneExport);
    for (const field of f.fields) expect(startSettingsBlock(await f.bake()) ?? {}).not.toHaveProperty(field);
    await f.store.document.redo();
    expect(startSettingsBlock(await f.bake())).toMatchObject(START_SHARING_VALUES);
  });

  it('clears stale snapshot fields when the next loaded document has no start/sharing opinion', () => {
    const root = new Group(); root.userData.realvirtual = { SceneSettings: { gridSizeMm: 250 } };
    const settings = sceneSettingsPredecessor({ catalogUrls: [], ...START_SHARING_VALUES }, { gridSizeMm: 250 }, root, []);
    expect(settings.gridSizeMm).toBe(250);
    for (const field of Object.keys(START_SHARING_VALUES)) expect(settings).not.toHaveProperty(field);
  });

  it('uses the standalone editor history and exports undo/redo without node overlays', async () => {
    const f = await sceneSettingsStartFixture();
    Object.assign(f.viewer, { modes: { activeMode: 'editor' } });
    const asset = scratchAssetDocument(f.viewer, 'Plant');
    setActiveAssetContext({ viewer: f.viewer, doc: asset });
    try {
      expect(await f.patch(START_SHARING_VALUES)).toMatchObject({ ok: true });
      expect(asset.document.opCount).toBe(1); expect(f.store.document.opCount).toBe(0);
      expect(projectedOps(asset.document.ops, 'asset')).toEqual(asset.document.ops);
      expect(editsBeyondAuthoredTree(materialise(asset.document.ops)).rootComponents?.SceneSettings).toEqual(START_SHARING_VALUES);
      const exporter = await loadAssetGlbExporter();
      expect(startSettingsBlock(new Uint8Array(await exporter.exportAssetGlb(f.viewer.currentModelRoot!, 'Plant')))).toMatchObject(START_SHARING_VALUES);
      await asset.undo();
      const undone = new Uint8Array(await exporter.exportAssetGlb(f.viewer.currentModelRoot!, 'Plant'));
      for (const field of f.fields) expect(startSettingsBlock(undone) ?? {}).not.toHaveProperty(field);
      await asset.redo(); expect(f.settings()).toMatchObject(START_SHARING_VALUES);
    } finally { asset.dispose(); setActiveAssetContext(null); }
  });

  it('restores an OPFS base plus persisted JSON op tail into scene and editor histories', async () => {
    const f = await sceneSettingsStartFixture();
    await f.patch(START_SHARING_VALUES);
    const ops = JSON.parse(JSON.stringify(f.store.document.ops));
    const blob = new Blob([arrayBuffer(f.bytes)]), sha = await sha256OfBlob(blob);
    const frame = rootFrame(null, 'plan-2563-start-settings');
    await putBlob(sha, blob);
    try {
      await saveDocumentDraft({ frame, shell: { id: 'plan-2563-start-settings', name: 'Plant',
        base: { kind: 'document', documentId: 'plan-2563-start-settings', name: 'Plant', path: 'Plant.glb' }, createdAt: 1 }, ops });
      const recovered = await loadDocumentDraft(frame);
      expect(recovered?.ops).toEqual(ops);
      const bytes = await (await getBlob(sha))!.arrayBuffer();
      for (const mode of ['hmi', 'editor']) {
        const loaded = await reloadStartSettings(bytes);
        Object.assign(f.viewer, { currentModelRoot: loaded.root, registry: loaded.registry, modes: { activeMode: mode } });
        const asset = mode === 'editor' ? scratchAssetDocument(f.viewer, 'Recovered') : null;
        const document = asset?.document ?? f.store.document;
        if (!asset) await document.undo();
        await document.replayOps(recovered!.ops);
        expect(f.settings()).toMatchObject(START_SHARING_VALUES);
        await document.undo();
        for (const field of f.fields) expect(f.settings() ?? {}).not.toHaveProperty(field);
        await document.redo(); expect(f.settings()).toMatchObject(START_SHARING_VALUES);
        asset?.dispose();
      }
    } finally { await clearDocumentDraft(frame); await deleteBlob(sha); }
  });

  it('feeds a recovered root-component tail through the real viewer load before the next command', async () => {
    const f = await sceneSettingsStartFixture();
    await f.patch({ StartMode: 'hmi', ShareLockMode: 'planner' });
    const tail = JSON.parse(JSON.stringify(f.store.document.ops));
    const handle = await createTestViewer('webgl');
    const store = new SceneStore(handle.viewer);
    const internals = store as unknown as {
      _loadIntoWorkspace(scene: RvScene, saved: RvScene | null): Promise<void>;
      _planDocumentRecovery(scene: RvScene, saved: RvScene | null): Promise<unknown>;
      _ensureBaseBytes(): Promise<ArrayBuffer | null>;
      _bakeCurrent(): Promise<Uint8Array | null>;
    };
    const scene = makeDraftScene({ kind: 'builtin', url: 'https://example.invalid/plant.glb', label: 'Plant' }, 'Plant');
    const recovery = vi.spyOn(internals, '_planDocumentRecovery').mockResolvedValue({
      truth: 'ops', cache: 'valid', tail, unreinstated: 0, record: null,
    });
    const resolve = vi.mocked(sceneGlbIo.resolveSceneOpen).mockResolvedValueOnce({
      scene: { ...scene, edits: { ops: [], settings: { ...scene.edits.settings } } }, fromGlb: true, data: arrayBuffer(f.bytes),
    });
    const base = vi.spyOn(internals, '_ensureBaseBytes').mockResolvedValue(arrayBuffer(f.bytes));
    try {
      await internals._loadIntoWorkspace(scene, null); setSceneStore(store);
      expect(getSceneSettings(handle.viewer.currentModelRoot!)).toMatchObject({ StartMode: 'hmi', StartEnabled: true, ShareLockMode: 'planner' });
      const registry = new CommandRegistry(); ensureSceneSettingsCommandsRegistered(registry);
      expect(await registry.execute(SCENE_SETTINGS_PATCH_COMMAND, { fields: { StartMode: 'des' } }, { viewer: handle.viewer, origin: 'mcp' }))
        .toMatchObject({ ok: true });
      await store.document.undo();
      expect(startSettingsBlock((await internals._bakeCurrent())!)).toMatchObject({ StartMode: 'hmi', ShareLockMode: 'planner' });
      await store.document.undo();
      for (const field of ['StartEnabled', 'StartMode', 'ShareLockMode']) {
        expect(startSettingsBlock((await internals._bakeCurrent())!) ?? {}).not.toHaveProperty(field);
      }
    } finally {
      recovery.mockRestore(); resolve.mockRestore(); base.mockRestore(); store.dispose(); handle.dispose(); setSceneStore(f.store);
    }
  });
});
