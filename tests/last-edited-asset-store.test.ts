// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * last-edited-asset-store (plan-410 F2) — the editor's memory of the asset it
 * opened last: persistence round-trip, schema versioning, and the two things it
 * must refuse to remember (an Untitled document, and anything corrupt).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  saveLastEditedAsset,
  loadLastEditedAsset,
  clearLastEditedAsset,
  saveEditorDescent,
  loadEditorDescent,
  clearEditorDescent,
} from '@rv-private/plugins/asset-editor/last-edited-asset-store';
import { EDITOR_LAST_ASSET_KEY, ALL_RV_STORAGE_KEYS } from '../src/core/hmi/rv-storage-keys';
import { validatedLastEditedBase } from '@rv-private/plugins/asset-editor/editor-document-open';
import { restorableDescent } from '@rv-private/plugins/asset-editor/editor-document-stack';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { documentBase, projectDocumentBase } from '../src/core/editor/active-asset-store';

beforeEach(() => {
  try { localStorage.removeItem(EDITOR_LAST_ASSET_KEY); } catch { /* ignore */ }
});

describe('last-edited-asset-store', () => {
  it.each(['other-id', 'legacy-id'])('refuses an ownerless memory and descent in a same-path project (%s)', id => {
    const path = 'library/Alpha.glb';
    const a = installFakeDocumentProject({ id: 'A', documents: [{ id: 'legacy-id', name: 'Alpha', path }] });
    const root = documentBase('legacy-id', 'Alpha', path);
    try {
      saveLastEditedAsset(root);
      saveEditorDescent({ root, referenceNodeIds: ['n1'], topPath: 'child.glb' });
    } finally { a.restore(); }
    const b = installFakeDocumentProject({ id: 'B', documents: [{ id, name: 'Alpha', path }] });
    try {
      expect(validatedLastEditedBase({} as never)).toBeNull();
      expect(restorableDescent({} as never, documentBase(id, 'Alpha', path, 'B'))).toBeNull();
      expect(loadLastEditedAsset()).toEqual(root);
    } finally { b.restore(); clearEditorDescent(); }
  });

  it('follows a qualified ID after rename even when the previous path was reused', () => {
    const project = installFakeDocumentProject({ id: 'B', documents: [
      { id: 'new', name: 'Alpha', path: 'Alpha.glb' }, { id: 'original', name: 'Beta', path: 'Beta.glb' },
    ] });
    try {
      saveLastEditedAsset(documentBase('original', 'Alpha', 'Alpha.glb', 'B'));
      expect(validatedLastEditedBase({} as never)).toEqual(documentBase('original', 'Beta', 'Beta.glb', 'B'));
    } finally { project.restore(); }
  });

  it('persists and restores a libraryGlb base', () => {
    saveLastEditedAsset(projectDocumentBase('library/Custom/a.glb', 'a'));
    expect(loadLastEditedAsset()).toMatchObject(projectDocumentBase('library/Custom/a.glb', 'a'));
  });

  it('persists and restores a providerAsset identity (never a URL)', () => {
    saveLastEditedAsset({
      kind: 'providerAsset',
      providerId: 'cloud',
      sourceId: 'team-lib',
      assetId: 'a-42',
      label: 'Gripper',
    });
    const restored = loadLastEditedAsset();
    expect(restored).toMatchObject({ kind: 'providerAsset', assetId: 'a-42', label: 'Gripper' });
    // The whole point of storing identity: no stale blob: URL can sneak in.
    expect(JSON.stringify(restored)).not.toContain('blob:');
  });

  /**
   * plan-719 F3: no live code can produce this base any more, so the guard is
   * restated against what CAN still arrive — a value out of an older record —
   * with the corrupt-JSON half unchanged. Written with a cast on purpose: the
   * point of the test is that the type system already refuses it, and the
   * reader has to refuse it too.
   */
  it('never persists a legacy homeless base and survives corrupt JSON', () => {
    saveLastEditedAsset({ kind: 'empty' } as never);
    expect(loadLastEditedAsset()).toBeNull();

    localStorage.setItem(EDITOR_LAST_ASSET_KEY, '{broken');
    expect(loadLastEditedAsset()).toBeNull();
  });

  it('a legacy homeless save does not overwrite a real memory', () => {
    saveLastEditedAsset(projectDocumentBase('library/Custom/a.glb', 'a'));
    saveLastEditedAsset({ kind: 'empty' } as never);
    expect(loadLastEditedAsset()).toMatchObject({ path: 'library/Custom/a.glb' });
  });

  it('rejects a record from an unknown schema version', () => {
    localStorage.setItem(EDITOR_LAST_ASSET_KEY, JSON.stringify({
      v: 99,
      base: projectDocumentBase('library/Custom/a.glb', 'a'),
      savedAt: Date.now(),
    }));
    expect(loadLastEditedAsset()).toBeNull();
  });

  it('rejects a structurally incomplete base', () => {
    localStorage.setItem(EDITOR_LAST_ASSET_KEY, JSON.stringify({
      v: 1,
      base: { kind: 'libraryGlb', fileName: 'a.glb' },  // no relPath
      savedAt: Date.now(),
    }));
    expect(loadLastEditedAsset()).toBeNull();
  });

  it('READS a legacy record and hands back the document it names (plan-716 §2.6)', () => {
    // Read tolerance for one release generation. Without it, every user's
    // last-edited pointer is silently forgotten by the upgrade that collapses
    // the kinds — the one thing this store exists to remember.
    for (const legacy of [
      { kind: 'libraryGlb', fileName: 'a.glb', relPath: 'Custom/a.glb' },
      { kind: 'projectDocument', relPath: 'models/Cell.glb', name: 'Cell' },
    ]) {
      localStorage.setItem(EDITOR_LAST_ASSET_KEY, JSON.stringify({
        v: 1, base: legacy, savedAt: Date.now(),
      }));
      const restored = loadLastEditedAsset();
      expect(restored?.kind, legacy.kind).toBe('document');
      expect((restored as { path: string }).path, legacy.kind).toBe(
        legacy.kind === 'libraryGlb' ? 'library/Custom/a.glb' : 'models/Cell.glb',
      );
    }
  });

  it('a legacy SCENE record is refused — it was never re-openable by path', () => {
    // The former `sceneDocument` was excluded from this store on purpose, and
    // the collapse must not smuggle it back in: it upgrades to a document with
    // an empty path, which `isRestorableBase` rejects.
    localStorage.setItem(EDITOR_LAST_ASSET_KEY, JSON.stringify({
      v: 1,
      base: { kind: 'sceneDocument', sceneId: 'doc_plant', sceneName: 'Plant' },
      savedAt: Date.now(),
    }));
    expect(loadLastEditedAsset()).toBeNull();
  });

  it('clear forgets the memory', () => {
    saveLastEditedAsset(projectDocumentBase('library/Custom/a.glb', 'a'));
    clearLastEditedAsset();
    expect(loadLastEditedAsset()).toBeNull();
  });

  it('the key is registered so "Reset all" clears it too', () => {
    expect(ALL_RV_STORAGE_KEYS as readonly string[]).toContain(EDITOR_LAST_ASSET_KEY);
  });
});

describe('editor descent (drill-in stack across a reload)', () => {
  beforeEach(() => clearEditorDescent());

  it('round-trips root, reference ids and the child it ended in', () => {
    const root = projectDocumentBase('layouts/line.glb', 'line');
    saveEditorDescent({ root, referenceNodeIds: ['n1', 'n2'], topPath: 'library/cell.glb' });
    expect(loadEditorDescent()).toEqual({ root, referenceNodeIds: ['n1', 'n2'], topPath: 'library/cell.glb' });
  });

  it('forgets the descent when the chain is back at the root', () => {
    const root = projectDocumentBase('layouts/line.glb', 'line');
    saveEditorDescent({ root, referenceNodeIds: ['n1'], topPath: 'library/cell.glb' });
    saveEditorDescent({ root, referenceNodeIds: [], topPath: 'layouts/line.glb' });
    expect(loadEditorDescent()).toBeNull();
  });

  it('reads a corrupt record as no descent', () => {
    localStorage.setItem(`${EDITOR_LAST_ASSET_KEY}:descent`, '{"v":1,"root":{"kind":"empty"},"referenceNodeIds":["x"]}');
    expect(loadEditorDescent()).toBeNull();
    localStorage.setItem(`${EDITOR_LAST_ASSET_KEY}:descent`, 'not json');
    expect(loadEditorDescent()).toBeNull();
  });
});
