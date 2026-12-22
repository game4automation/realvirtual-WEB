// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FolderBackend as FolderBackendType } from '../src/core/project/backends/folder-backend';

const h = vi.hoisted(() => ({ backend: null as FolderBackendType | null, sceneStore: null as unknown }));
vi.mock('../src/core/project/project-store', () => ({
  getProjectStore: () => ({ getBackend: () => h.backend, getProject: () => ({ id: 'prj_lost' }) }),
}));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => h.sceneStore }));
// Only serialization is stubbed: the save, FS reads, revision checks and failure mapping are real.
vi.mock('../src/core/editor/rv-asset-glb-export-loader', () => ({
  loadAssetGlbExporter: async () => ({ exportAssetGlb: async () => new TextEncoder().encode('GLB:edited').buffer }),
}));

import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { forgetSavedRevisions, noteLoadedRevision, saveDocument } from '../src/core/editor/rv-save-document';
import { documentBase, setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { getPendingSaveDialog, resetSaveDialogsForTests, subscribeSaveDialogs } from '../src/core/hmi/scene/save-dialog-store';
import { McpEditorTools } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import { McpSceneTools } from '../src/plugins/mcp-bridge/rv-mcp-scene-tools';
import * as saveFlow from '@rv-private/plugins/asset-editor/save-flow';
import { asDirHandle, FakeDir } from './helpers/fake-fs-handles';

const PATH = 'Hochregal.glb';
const MESSAGE = 'The project folder is lost or unreachable — re-link it (Projects > Add an existing project folder)';

async function fixture(loseProject = true, loseDocument = true) {
  const root = new FakeDir('customer');
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 2, id: 'prj_lost', name: 'Customer',
    documents: [{ id: 'doc_highbay', name: 'Hochregal', path: PATH }],
  }));
  root.seedBytes(PATH, new TextEncoder().encode('GLB:original'));
  const backend = new FolderBackend(asDirHandle(root), { writable: true });
  h.backend = backend;
  await backend.readManifest();
  await backend.activate();
  await noteLoadedRevision(backend, PATH);
  const revision = (await backend.readDocument(PATH))!.revision;
  if (loseDocument) await root.removeEntry(PATH);
  if (loseProject) await root.removeEntry('project.json');

  const base = documentBase('doc_highbay', 'Hochregal', PATH);
  const idle = Promise.resolve();
  const markSaved = vi.fn();
  const doc = {
    name: 'Hochregal', base, dirty: true, isBound: false, lockOwner: null,
    tryLock: () => ({ kind: 'save', token: Symbol('save'), generation: 1 }), unlock: () => {},
    getSnapshot: () => ({ base }), markSaved,
    document: { whenIdle: () => idle, opCount: 1, runExclusive: <T,>(work: () => Promise<T>) => work() },
  };
  const viewer = { currentModelRoot: {}, modes: { activeMode: 'editor' }, emit: () => {} };
  const ctx = { viewer, doc } as unknown as ActiveAssetContext;
  setActiveAssetContext(ctx);
  return { root, backend, revision, ctx, markSaved };
}

afterEach(() => {
  setActiveAssetContext(null);
  h.backend = null;
  h.sceneStore = null;
  forgetSavedRevisions();
  resetSaveDialogsForTests();
  vi.restoreAllMocks();
});

describe('LOP #517: UI and MCP save failures agree', () => {
  it('the shared editor save returns the named error and keeps the document unsaved', async () => {
    const { ctx, markSaved, root } = await fixture();
    expect(await saveDocument(ctx.viewer, ctx.doc)).toEqual({ kind: 'error', code: 'project-folder-lost', message: MESSAGE });
    expect(markSaved).not.toHaveBeenCalled();
    expect(root.childNames()).toEqual([]);
  });

  it('the existing UI save problem dialog shows the English re-link action', async () => {
    const { ctx, markSaved } = await fixture();
    const reasons: string[] = [];
    const off = subscribeSaveDialogs(() => {
      const pending = getPendingSaveDialog();
      if (pending?.kind === 'save-problem') {
        reasons.push(pending.reason);
        pending.resolve('cancel');
      }
    });
    try { expect(await saveFlow.runSaveFlow(ctx)).toBe(false); }
    finally { off(); }
    expect(reasons).toEqual([MESSAGE]);
    expect(markSaved).not.toHaveBeenCalled();
  });

  it('refuses a save when only the manifest disappeared, preserving the document bytes', async () => {
    const { ctx, root, markSaved } = await fixture(true, false);
    expect(await saveDocument(ctx.viewer, ctx.doc)).toEqual({ kind: 'error', code: 'project-folder-lost', message: MESSAGE });
    expect(await root.readText(PATH)).toBe('GLB:original');
    expect(markSaved).not.toHaveBeenCalled();
  });

  it('Save as cannot recreate an emptied project', async () => {
    const { ctx, root } = await fixture();
    expect(await saveDocument(ctx.viewer, ctx.doc, { forceNamePrompt: true, requestName: async () => 'Copy' }))
      .toEqual({ kind: 'error', code: 'project-folder-lost', message: MESSAGE });
    expect(root.childNames()).toEqual([]);
  });

  it('web_editor_save returns the same named code and sentence', async () => {
    const { ctx, root, markSaved } = await fixture();
    const tools = new McpEditorTools(() => ctx.viewer);
    // Avoid loading unrelated editor actions; the real save-flow module still calls saveDocument.
    vi.spyOn(tools as unknown as { _load(): Promise<{ save: typeof saveFlow }> }, '_load')
      .mockResolvedValue({ save: saveFlow });
    expect(JSON.parse(await tools.webEditorSave(''))).toMatchObject({
      outcome: 'error', code: 'project-folder-lost', error: MESSAGE,
    });
    expect(root.childNames()).toEqual([]);
    expect(markSaved).not.toHaveBeenCalled();
  });

  it('a genuinely deleted document still returns the old conflict, without a project error code', async () => {
    const { ctx, revision } = await fixture(false);
    expect(await saveDocument(ctx.viewer, ctx.doc)).toEqual({
      kind: 'conflict', message: `"${PATH}" no longer exists — expected revision ${revision.slice(0, 12)}.`,
    });
  });

  it('planner UI and web_document_save propagate the backend error', async () => {
    const { backend, revision } = await fixture();
    const sceneStore = {
      lineage: 'planner' as const,
      getSnapshot: () => ({ draft: { name: 'Hochregal' }, dirty: true, transient: false, isDraft: false, saved: { id: 'doc_highbay' } }),
      save: async () => {
        await backend.writeDocument(PATH, new Uint8Array([1]), { expectedRevision: revision });
        return 'saved' as const;
      },
      saveAs: async () => 'unused',
    };
    h.sceneStore = sceneStore;
    expect(await saveDocument(null, sceneStore)).toEqual({ kind: 'error', code: 'project-folder-lost', message: MESSAGE });
    expect(JSON.parse(await new McpSceneTools(() => undefined).webDocumentSave(''))).toMatchObject({
      saved: false, code: 'project-folder-lost', error: MESSAGE,
    });
  });
});
