// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { onlineLibraryCopyRefusal, ONLINE_LIBRARY_COPY_NOTICE } from '../src/core/library/library-copy-policy';
import { copyLibraryDocumentIntoProject } from '../src/core/library/library-copy-into-project';
import { registerLibrarySourceProvider, resetLibrarySourceRegistryForTests, type LibrarySource } from '../src/core/library/library-source-registry';
import { decideSaveVerb } from '../src/core/editor/rv-save-document';
import { setActiveAssetContext, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { setActiveDocumentView, resetActiveDocumentViewForTests, getActiveDocumentView } from '../src/core/editor/active-document-view';
import { DocumentCard } from '../src/core/hmi/scene/DocumentCard';
import { askSaveProblem, askSaveName, getPendingSaveDialog, resetSaveDialogsForTests } from '../src/core/hmi/scene/save-dialog-store';
import { downloadAssetGlb } from '../src/core/editor/rv-asset-library-save';
import { copyDocumentAcrossSources } from '../src/core/library/library-asset-ops';
import { Group } from 'three';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { sceneOnlineLibraryCopyRefusal } from '../src/core/library/scene-library-copy-policy';
import { McpExportTools } from '../src/plugins/mcp-bridge/rv-mcp-export-tools';
import { SceneStore } from '../src/core/hmi/scene/scene-store';

afterEach(() => {
  cleanup();
  resetLibrarySourceRegistryForTests();
  setOpenDocumentBase(null);
  setActiveAssetContext(null);
  resetActiveDocumentViewForTests();
  resetSaveDialogsForTests();
});

const base = { kind: 'providerAsset' as const, providerId: 'library-projects', sourceId: 'parts', assetId: 'part', label: 'Part' };

function registerSource(kind: LibrarySource['kind']) {
  registerLibrarySourceProvider({
    id: base.providerId, subscribe: () => () => {},
    listSources: () => [{
      id: base.sourceId, label: 'Parts', kind, writable: false, loaded: true,
      listEntries: () => [], getEntry: () => null,
      resolveAsset: async () => { throw new Error('must not read bytes'); },
    }],
  });
}

describe('online library copy policy', () => {
  function sceneWithPlacement() {
    const root = new Group();
    const assembly = new Group();
    const part = new Group();
    setAssetReference(part, { providerId: base.providerId, sourceId: base.sourceId, assetId: base.assetId });
    assembly.add(part);
    root.add(assembly);
    return root;
  }

  it.each(['bundled', 'local', 'project', 'url'] as const)('checks nested %s placements with the shared source policy', kind => {
    registerSource(kind);
    expect(sceneOnlineLibraryCopyRefusal(sceneWithPlacement())).toBe(kind === 'url' ? ONLINE_LIBRARY_COPY_NOTICE : null);
    expect(sceneOnlineLibraryCopyRefusal(null)).toBeNull();
  });

  it('refuses animated MCP export before dispatch or recording', async () => {
    registerSource('url');
    const tools = new McpExportTools(() => ({ currentModelRoot: sceneWithPlacement() }) as never);
    expect(JSON.parse(await tools.webExportUsd('animated', 'Part', 30, 1))).toEqual({ error: ONLINE_LIBRARY_COPY_NOTICE });
  });

  it('refuses direct scene embedding while preserving reference export', async () => {
    registerSource('url');
    const bytes = new Uint8Array([1, 2, 3]);
    const bake = vi.fn(async () => bytes);
    const store = Object.assign(Object.create(SceneStore.prototype), {
      _workspace: {}, _viewer: { currentModelRoot: sceneWithPlacement() }, _bakeCurrent: bake,
    }) as SceneStore;
    await expect(store.exportSceneGlb({ embedReferences: true })).rejects.toThrow(ONLINE_LIBRARY_COPY_NOTICE);
    expect(bake).not.toHaveBeenCalled();
    await expect(store.exportSceneGlb({ embedReferences: false })).resolves.toBe(bytes);
  });

  it('disables embedding on the card and refuses a stale capability while keeping Save and reference export', async () => {
    registerSource('url');
    const root = sceneWithPlacement();
    setActiveAssetContext({ viewer: { currentModelRoot: root }, doc: {} } as never);
    const save = vi.fn(async () => ({ status: 'saved' as const }));
    const run = vi.fn(async () => new Uint8Array([1]));
    setActiveDocumentView({
      name: 'Plant', crumbs: [], dirty: true, busy: false, stackDirty: false, stale: false,
      saveVerb: 'save', sourceMode: 'planner', actions: { save, exportGlb: { fileName: 'plant.glb', run } },
    });
    const view = getActiveDocumentView()!;
    expect(view.actions.exportGlb!.embedRefusal).toBe(ONLINE_LIBRARY_COPY_NOTICE);
    await expect(view.actions.save()).resolves.toEqual({ status: 'saved' });
    await expect(view.actions.exportGlb!.run({ embedReferences: false })).resolves.toEqual(new Uint8Array([1]));
    run.mockClear();
    await expect(view.actions.exportGlb!.run({ embedReferences: true })).rejects.toThrow(ONLINE_LIBRARY_COPY_NOTICE);
    expect(run).not.toHaveBeenCalled();
    render(<DocumentCard activeMode="planner" />);
    fireEvent.click(screen.getByLabelText('More actions'));
    fireEvent.click(screen.getByTestId('document-card-verb-export-glb'));
    const checkbox = await screen.findByRole('checkbox', { name: 'Embed references' });
    expect((checkbox as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(ONLINE_LIBRARY_COPY_NOTICE)).toBeTruthy();
  });

  it('blocks copy and save with the same actionable reason before prompting or reading bytes', async () => {
    registerSource('url');
    const untouched = vi.fn(() => { throw new Error('must not access the target'); });
    expect(await copyLibraryDocumentIntoProject('parts', 'part', {
      getBackend: untouched, getProject: untouched, applyManifestDelta: untouched,
    })).toEqual({ kind: 'error', message: ONLINE_LIBRARY_COPY_NOTICE });
    expect(untouched).not.toHaveBeenCalled();
    expect(decideSaveVerb({ lineage: 'editor', base, name: 'Part' }, null))
      .toEqual({ verb: 'blocked', reason: ONLINE_LIBRARY_COPY_NOTICE });
    setOpenDocumentBase(base);
    await expect(askSaveName({ documentKey: 'Part', initial: 'Part' })).rejects.toThrow(ONLINE_LIBRARY_COPY_NOTICE);
    expect(getPendingSaveDialog()).toBeNull();
  });

  it('refuses the direct GLB download and removes the save-problem download fallback', async () => {
    registerSource('url');
    setOpenDocumentBase(base);
    await expect(downloadAssetGlb({} as never, { base } as never, 'Part')).rejects.toThrow(ONLINE_LIBRARY_COPY_NOTICE);
    const answer = askSaveProblem({ reason: ONLINE_LIBRARY_COPY_NOTICE, canDownload: true });
    const dialog = getPendingSaveDialog();
    expect(dialog).toMatchObject({ kind: 'save-problem', canDownload: false });
    if (dialog?.kind === 'save-problem') dialog.resolve('cancel');
    await expect(answer).resolves.toBe('cancel');
  });

  it.each(['bundled', 'local', 'project'] as const)('keeps the save-into-project path for %s sources', kind => {
    registerSource(kind);
    expect(onlineLibraryCopyRefusal(base)).toBeNull();
    expect(decideSaveVerb({ lineage: 'editor', base, name: 'Part' }, { writable: true } as never).verb).toBe('save-into-project');
  });

  it('keeps provider/source identity separate and recognises an unavailable official online source', () => {
    registerSource('url');
    expect(onlineLibraryCopyRefusal({ ...base, providerId: 'other' })).toBeNull();
    expect(onlineLibraryCopyRefusal({ providerId: 'other', sourceId: 'prj_realvirtual_hosted_library' })).toBeNull();
    expect(onlineLibraryCopyRefusal({ providerId: 'global', sourceId: 'https://library.realvirtual.io/realvirtual/catalog.json' })).toBe(ONLINE_LIBRARY_COPY_NOTICE);
    expect(onlineLibraryCopyRefusal({ libraryProjectId: 'prj_realvirtual_hosted_library' })).toBe(ONLINE_LIBRARY_COPY_NOTICE);
    expect(onlineLibraryCopyRefusal({ libraryProjectId: 'prj_realvirtual_library' })).toBeNull();
  });

  it('refuses a remote transfer without reading document bytes or writing a target', async () => {
    const read = vi.fn();
    const result = await copyDocumentAcrossSources({
      source: { backendId: 'remote:https://library.example/parts/', readDocumentUrl: read }, target: null,
    } as never, { id: 'part', path: 'part.glb', name: 'Part' });
    expect(result).toEqual({ kind: 'error', message: ONLINE_LIBRARY_COPY_NOTICE });
    expect(read).not.toHaveBeenCalled();
  });

  it('allows the built-in library through the shared remote backend transfer gate', async () => {
    const result = await copyDocumentAcrossSources({
      source: {
        backendId: 'remote:https://app.example/library/',
        readProjectInfo: async () => ({ projectId: 'prj_realvirtual_library', libraryIds: [] }),
      },
      target: { writable: false, label: 'Target' },
    } as never, { id: 'part', path: 'part.glb', name: 'Part' });
    expect(result).toEqual({ kind: 'error', message: '"Target" is read-only.' });
  });

  it('removes copy/export capabilities from DocumentCard and shows the reason on Save', async () => {
    registerSource('url');
    setOpenDocumentBase(base);
    const save = vi.fn(async () => ({ status: 'saved' as const }));
    setActiveDocumentView({
      name: 'Part', crumbs: [], dirty: true, busy: false, stackDirty: false, stale: false,
      saveVerb: 'save-into-project', sourceMode: 'editor',
      actions: {
        save, menu: [{ id: 'save-as', label: 'Save into project', run: vi.fn() }],
        exportGlb: { fileName: 'part.glb', run: vi.fn() },
      },
    });
    render(<DocumentCard activeMode="editor" />);
    expect(screen.queryByTestId('document-card-more')).toBeNull();
    fireEvent.click(screen.getByTestId('document-card-save'));
    expect(screen.getByTestId('document-card-notice').textContent).toBe(ONLINE_LIBRARY_COPY_NOTICE);
    expect(save).not.toHaveBeenCalled();
    expect(await getActiveDocumentView()!.actions.save()).toEqual({ status: 'blocked', reason: ONLINE_LIBRARY_COPY_NOTICE });
    expect(getActiveDocumentView()!.actions.exportGlb).toBeUndefined();
  });
});
