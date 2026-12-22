// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  realStore: null as import('../src/core/project/project-store').ProjectStore | null, guard: vi.fn(), switch: vi.fn(), create: vi.fn(), open: vi.fn(),
  backend: { kind: 'browser' }, project: { id: 'workspace-default', name: 'Browser project' },
}));
vi.mock('../src/core/project/project-store', async original => ({ ...await original<typeof import('../src/core/project/project-store')>(), getProjectStore: () => h.realStore ?? ({
  getBackend: () => h.backend, getProject: () => h.project,
  guardPlannerArrival: h.guard, openWorkspaceProject: h.switch,
  getSnapshot: () => ({ backendKind: 'browser', documents: [] }),
}) }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => ({}) }));
vi.mock('../src/core/project/rv-document-ops', async original => ({ ...await original<typeof import('../src/core/project/rv-document-ops')>(), createDocument: h.create }));
vi.mock('../src/core/hmi/projects/ProjectsDashboardHost', () => ({ openDocumentAsWorkingScene: vi.fn() }));
vi.mock('../src/core/hmi/projects/open-recent-entry', () => ({ openProjectDocument: h.open }));
import { newDraft } from '../src/core/drafts/draft-body';

const viewer = () => ({ documentOpenId: 1, modes: { has: (id: string) => id === 'editor', lockedMode: null } } as never);

beforeEach(() => {
  vi.clearAllMocks();
  h.project = { id: 'workspace-default', name: 'Browser project' };
  h.guard.mockResolvedValue(true);
  h.create.mockResolvedValue({ documentId: 'draft', relPath: 'Drafts/Untitled.glb', name: 'Untitled' });
  h.open.mockResolvedValue('opened');
});
describe('new draft lifecycle', () => {
  it('creates with an explicit identity in Drafts before opening', async () => {
    const result = await newDraft(viewer());
    expect(result).toEqual({ documentId: 'draft', projectId: 'workspace-default', path: 'Drafts/Untitled.glb', name: 'Untitled' });
    expect(h.create).toHaveBeenCalledWith(expect.anything(), 'Untitled', {
      folder: 'Drafts', documentId: expect.any(String),
    });
    expect(h.create.mock.invocationCallOrder[0]).toBeLessThan(h.open.mock.invocationCallOrder[0]);
    expect(h.open).toHaveBeenCalledExactlyOnceWith({
      projectId: 'workspace-default', projectName: 'Browser project', backend: 'browser',
      documentId: 'draft', targetMode: 'editor',
    }, expect.anything());
  });
  it('does nothing when the dirty guard is cancelled', async () => {
    h.guard.mockResolvedValue(false);
    await expect(newDraft(viewer())).rejects.toThrow('cancelled');
    expect(h.switch).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
  });
  it('does not open after a failed create', async () => {
    h.create.mockRejectedValue(new Error('disk full'));
    await expect(newDraft(viewer())).rejects.toThrow('disk full');
    expect(h.open).not.toHaveBeenCalled();
  });
  it('opens the browser project before creating from a folder project', async () => {
    h.project = { id: 'folder', name: 'Folder' };
    h.switch.mockImplementation(async () => { h.project = { id: 'workspace-default', name: 'Browser project' }; return true; });
    await newDraft(viewer());
    expect(h.switch).toHaveBeenCalledWith({ skipDirtyGuard: true });
    expect(h.switch.mock.invocationCallOrder[0]).toBeLessThan(h.create.mock.invocationCallOrder[0]);
    expect(h.open.mock.calls[0][0]).toMatchObject({ projectId: 'workspace-default', targetMode: 'editor' });
  });
});

// Real ProjectStore and document ops, with the established CAS storage fixture.
it('persists bytes before rows, allocates Untitled names and reconstructs the saved manifest', async () => {
  const { ProjectStore } = await vi.importActual<typeof import('../src/core/project/project-store')>('../src/core/project/project-store');
  const { createDocument } = await vi.importActual<typeof import('../src/core/project/rv-document-ops')>('../src/core/project/rv-document-ops');
  const { installFakeDocumentProject } = await import('./helpers/fake-document-project');
  h.realStore = new ProjectStore();
  const fixture = installFakeDocumentProject({ id: 'workspace-default' });
  const writeManifest = fixture.backend as typeof fixture.backend & { writeManifest(next: import('../src/core/project/rv-project-types').RvProject): Promise<void> };
  const original = writeManifest.writeManifest.bind(writeManifest);
  const committed: string[] = [];
  vi.spyOn(writeManifest, 'writeManifest').mockImplementation(async next => {
    for (const row of next.documents ?? []) {
      expect(fixture.files.get(row.path)?.byteLength).toBeGreaterThan(0);
      committed.push(row.path);
    }
    await original(next);
  });
  h.create.mockImplementation(createDocument);
  try {
    const a = await newDraft(viewer());
    const b = await newDraft(viewer());
    expect([a.path, b.path]).toEqual(['Drafts/Untitled.glb', 'Drafts/Untitled 2.glb']);
    expect([a.name, b.name]).toEqual(['Untitled', 'Untitled 2']);
    expect(a.documentId).not.toBe(b.documentId);
    expect(committed).toContain(b.path);
    expect(fixture.writes.every(write => write.expected === null)).toBe(true);
    const saved = await fixture.backend.readManifest();
    // Reconstruct from the backend, rather than reading the original store's rows.
    const reloaded = new ProjectStore();
    await reloaded.replaceManifest(saved!);
    expect(reloaded.getProject()?.documents).toEqual(saved?.documents);
    expect(saved?.documents?.map(row => row.id)).toEqual([a.documentId, b.documentId]);
    expect(h.open).toHaveBeenCalledTimes(2);
    expect(h.open.mock.calls.map(([target]) => [target.documentId, target.targetMode]))
      .toEqual([[a.documentId, 'editor'], [b.documentId, 'editor']]);
  } finally { fixture.restore(); h.realStore = null; vi.restoreAllMocks(); }
});
