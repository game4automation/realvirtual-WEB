// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, vi } from 'vitest';
import { ProjectStore } from '../src/core/project/project-store';
import { createDocument } from '../src/core/project/rv-document-ops';
import { newDocumentId } from '../src/core/project/rv-project-documents';
import { installFakeDocumentProject, fakeGlb } from './helpers/fake-document-project';
import { getProjectStore } from '../src/core/project/project-store';
describe('planner real store', () => {
  it('cancelled dirty guard leaves storage identical', async () => {
    const store = new ProjectStore();
    store.attachToSceneStore({ setSceneHydrator() {}, getSnapshot: () => ({ dirty: true, draft: { name: 'Existing' } }) });
    store.setDirtyGuard(() => 'cancel');
    const before = JSON.stringify({ ...localStorage });
    expect(await store.guardPlannerArrival()).toBe(false);
    expect(JSON.stringify({ ...localStorage })).toBe(before);
  });
  it('same named documents get independent minted ids and create-only bytes', async () => {
    const first = installFakeDocumentProject();
    try {
      const a = await createDocument(getProjectStore(), 'Planner', { bytes: fakeGlb(), documentId: newDocumentId() });
      const b = await createDocument(getProjectStore(), 'Planner', { bytes: fakeGlb(), documentId: newDocumentId() });
      expect(a.documentId).not.toBe(b.documentId);
      expect(first.documents()).toHaveLength(2);
      expect(first.writes.every(row => row.expected === null)).toBe(true);
    } finally { first.restore(); }
  });
});
