// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertOwns, type DocumentOpenContext } from '../src/core/engine/rv-document-open';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ProjectStore } from '../src/core/project/project-store';
import type { FakeDocumentProject } from './helpers/fake-document-project';

const h = vi.hoisted(() => ({
  store: null as ProjectStore | null,
  fixture: null as FakeDocumentProject | null,
  hasEditor: true,
  editorRuntime: 'detached' as string | undefined,
  rowModes: undefined as string[] | undefined,
  lockHeld: false,
  openDocumentId: null as string | null,
  scene: { openScene: vi.fn() },
  identity: vi.fn(),
  pending: vi.fn(),
}));
vi.mock('../src/core/project/project-store', async original => ({
  ...await original<typeof import('../src/core/project/project-store')>(),
  getProjectStore: () => h.store!,
}));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => ({
    // Validate the committed draft context before recording the original load options.
    openScene(id: string, { openContext, ...opts }: { openContext: DocumentOpenContext; modeDecidedByCaller?: boolean }) {
      assertOwns(openContext);
      return h.scene.openScene(id, opts);
    },
  }),
}));
vi.mock('../src/core/editor/active-asset-store', async original => ({
  ...await original<typeof import('../src/core/editor/active-asset-store')>(),
  setOpenDocumentBase: h.identity,
}));
vi.mock('@rv-private/plugins/asset-editor/shared/pending-open-store', async original => ({
  ...await original<typeof import('@rv-private/plugins/asset-editor/shared/pending-open-store')>(),
  setPendingAssetOpen: h.pending,
}));
// Spy on the target while running the real chain and the real dashboard handoff.
vi.mock('../src/core/hmi/projects/open-recent-entry', async original => {
  const actual = await original<typeof import('../src/core/hmi/projects/open-recent-entry')>();
  return { ...actual, openProjectDocument: vi.fn(actual.openProjectDocument) };
});

import { ProjectStore as RealProjectStore } from '../src/core/project/project-store';
import { startNewDraft } from '../src/core/hmi/document-commands';
import { __resetOpenRecentInFlight, openProjectDocument } from '../src/core/hmi/projects/open-recent-entry';
import { closeProjectsDashboard, getProjectsDashboardSnapshot, openProjectsDashboard } from '../src/core/hmi/projects/projects-dashboard-store';
import { installFakeDocumentProject } from './helpers/fake-document-project';

function makeModes(active = 'hmi', lockedMode: string | null = null) {
  const modes = {
    activeMode: active,
    lockedMode,
    has: (id: string) => id === 'editor' ? h.hasEditor : ['hmi', 'planner', 'viewer'].includes(id),
    list: () => ['hmi', 'planner', 'viewer', ...(h.hasEditor ? ['editor'] : [])].map(id => ({ id })),
    descriptor: (id: string) => ({ runtime: id === 'editor' ? h.editorRuntime : 'simulation' }),
    setMode: vi.fn((id: string) => {
      if (lockedMode && id !== lockedMode) throw new Error(`Locked to ${lockedMode}`);
      modes.activeMode = id;
    }),
    setModeAsync: async (id: string) => { modes.setMode(id); return true; },
    requestMode: async (id: string) => { modes.setMode(id); return true; },
    runExitGuards: vi.fn(async () => true),
    acquireSwitchLock: () => {
      if (h.lockHeld) return null;
      h.lockHeld = true;
      return Symbol('draft-open');
    },
    releaseSwitchLock: () => { h.lockHeld = false; },
  };
  return modes;
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, {
    hasEditor: true, editorRuntime: 'detached', rowModes: undefined, lockHeld: false, openDocumentId: null,
  });
  __resetOpenRecentInFlight();
  h.store = new RealProjectStore();
  h.fixture = installFakeDocumentProject({ id: 'workspace-default' });
  const replace = h.store.replaceManifest.bind(h.store);
  vi.spyOn(h.store, 'replaceManifest').mockImplementation(next => replace(h.rowModes
    ? { ...next, documents: next.documents?.map(row => ({ ...row, modes: h.rowModes })) } : next));
  h.scene.openScene.mockImplementation(async (id: string) => {
    const row = h.fixture!.documents().find(doc => doc.id === id)!;
    expect(h.fixture!.files.get(row.path)?.byteLength).toBeGreaterThan(0);
    h.openDocumentId = id;
  });
  openProjectsDashboard();
  expect(getProjectsDashboardSnapshot().open).toBe(true);
});

afterEach(() => {
  h.fixture?.restore();
  h.fixture = null;
  h.store = null;
  closeProjectsDashboard();
  vi.restoreAllMocks();
});

async function expectDraftOpened(modes: ReturnType<typeof makeModes>, targetMode: string, explicitEditor: boolean) {
  const viewer = { modes, documentOpenId: 1 } as unknown as RVViewer;
  const result = await startNewDraft(viewer);
  const [row] = h.fixture!.documents();
  expect(result).toEqual({ ok: true, value: {
    documentId: row.id, projectId: 'workspace-default', path: 'Drafts/Untitled.glb', name: 'Untitled',
  } });
  expect(h.fixture!.documents()).toHaveLength(1);
  expect(h.fixture!.writes).toEqual([{ relPath: row.path, expected: null }]);
  expect(openProjectDocument).toHaveBeenCalledExactlyOnceWith({
    projectId: 'workspace-default', projectName: h.fixture!.project().name, backend: 'browser', documentId: row.id,
    ...(explicitEditor ? { targetMode: 'editor' } : {}),
  }, expect.anything());
  expect(h.scene.openScene).toHaveBeenCalledExactlyOnceWith(row.id, { modeDecidedByCaller: true });
  expect(h.openDocumentId).toBe(row.id);
  expect(h.identity).toHaveBeenCalledExactlyOnceWith({ kind: 'document', documentId: row.id, path: '', name: 'Untitled' });
  if (explicitEditor) {
    expect(h.pending).toHaveBeenCalledExactlyOnceWith({ kind: 'document', documentId: row.id, path: row.path, name: 'Untitled' });
  } else {
    expect(h.pending).not.toHaveBeenCalled();
  }
  expect(modes.activeMode).toBe(targetMode);
  expect(h.lockHeld).toBe(false);
  expect(getProjectsDashboardSnapshot().open).toBe(false);
}

describe('startNewDraft through the real creation, open chain and handoff', () => {
  it.each(['hmi', 'planner', 'editor'])('opens the new document in the editor from %s', async active => {
    const modes = makeModes(active);
    await expectDraftOpened(modes, 'editor', true);
    expect(modes.setMode.mock.calls.map(([id]) => id)).toEqual(active === 'editor' ? ['hmi', 'editor'] : ['editor']);
  });

  it('creates and opens in HMI when a Community build or disabled feature has no editor mode', async () => {
    h.hasEditor = false;
    const modes = makeModes();
    await expectDraftOpened(modes, 'hmi', false);
    expect(modes.setMode).not.toHaveBeenCalled();
    expect(modes.runExitGuards).not.toHaveBeenCalled();
  });

  it('keeps the normal open mode under a viewer lock even when the editor is registered', async () => {
    const modes = makeModes('viewer', 'viewer');
    expect(modes.has('editor')).toBe(true);
    await expectDraftOpened(modes, 'viewer', false);
    expect(modes.setMode).not.toHaveBeenCalled();
  });

  it('keeps HMI when the row forbids a non-authoring editor mode', async () => {
    h.rowModes = ['hmi'];
    h.editorRuntime = undefined;
    const modes = makeModes();
    await expectDraftOpened(modes, 'hmi', false);
    expect(modes.setMode).not.toHaveBeenCalled();
  });

  it('allows the detached authoring editor for an HMI-restricted row, like Open in editor', async () => {
    h.rowModes = ['hmi'];
    await expectDraftOpened(makeModes(), 'editor', true);
  });
});
