// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { inventoryLinkedDocumentDrafts } from '../src/boot/boot-document-link';
import { documentBase, setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { clearSceneSyncNotices, onSceneSyncEvent, type SceneSyncEvent } from '../src/core/hmi/scene/rv-scene-live-sync';
import type { EditorDraftInventory } from '../src/core/editor/rv-editor-draft-recovery';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import type { RVViewer } from '../src/core/rv-viewer';

const state = vi.hoisted(() => ({ projectId: 'project-a', read: vi.fn() }));
vi.mock('../src/core/project/project-store', () => ({ getProjectStore: () => ({ getProject: () => ({ id: state.projectId }) }) }));
vi.mock('../src/core/editor/rv-editor-draft-recovery', () => ({ inventoryEditorDrafts: state.read }));
vi.mock('../src/core/library/library-document-edit', () => ({ recoverableLibraryIds: () => [] }));
vi.mock('../src/core/ops/rv-document-drafts', () => ({ sharedDocumentFrame: () => null }));

afterEach(() => { setActiveAssetContext(null); clearSceneSyncNotices(); vi.clearAllMocks(); });

describe('document-link inventory navigation races', () => {
  it.each(['unchanged', 'project', 'document', 'editor'] as const)('reports only while its navigation is current (%s)', async race => {
    state.projectId = 'project-a';
    const A = documentBase('doc-a', 'A', 'a.glb');
    const B = documentBase('doc-b', 'B', 'b.glb');
    let current = A;
    let finish!: (inventory: EditorDraftInventory) => void;
    state.read.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const events: SceneSyncEvent[] = [];
    const off = onSceneSyncEvent(e => events.push(e));
    try {
      const task = inventoryLinkedDocumentDrafts({ sceneStore: { documentIdentity: () => current },
        libraryProjectLoader: { getNodes: () => [] } } as never, { id: 'project-a' } as never, A);
      await vi.waitFor(() => expect(state.read).toHaveBeenCalledOnce());
      if (race === 'project') state.projectId = 'project-b';
      if (race === 'document') current = documentBase('doc-c', 'C', 'c.glb');
      if (race === 'editor') setActiveAssetContext({ doc: { base: B } as AssetDocument, viewer: {} as RVViewer });
      finish({ root: { projectId: 'project-a', rootDocumentId: 'session-b' }, base: B, name: 'B', stamp: '12' });
      await task;
      expect(events.filter(e => e.type === 'notice')).toHaveLength(race === 'unchanged' ? 1 : 0);
      if (race === 'unchanged') expect(events[0]).toMatchObject({ notice: {
        draftStamp: '12', message: 'The link opened "A". Your changes to "B" are kept and have not been opened.',
      } });
    } finally { off(); }
  });
});
