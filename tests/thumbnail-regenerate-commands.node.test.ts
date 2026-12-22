// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RvProject } from '../src/core/project/rv-project-types';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';

const fake = vi.hoisted(() => ({
  project: null as RvProject | null,
  backend: null as ProjectBackend | null,
  projects: new Map<string, RvProject>(),
  backends: new Map<string, ProjectBackend>(),
  linked: [] as { id: string; name: string }[],
  documentId: 'a', dirty: false, unsaved: false, activeEditor: null as unknown,
  resolve: vi.fn(), manifest: vi.fn(), openProject: vi.fn(), openDocument: vi.fn(),
  setPointer: vi.fn(), render: vi.fn(), encode: vi.fn(),
  sceneReady: vi.fn(),
}));

vi.mock('../src/core/project/project-store', () => ({ getProjectStore: () => store }));
vi.mock('../src/core/project/rv-project-linked', () => ({ readLinkedProjects: () => fake.linked }));
vi.mock('../src/core/project/rv-project-storage', () => ({ readManifest: fake.manifest }));
vi.mock('../src/core/hmi/projects/linked-project-verbs', () => ({ resolveLinkedOpen: fake.resolve }));
vi.mock('../src/core/hmi/projects/open-project-by-id', () => ({ openProjectById: fake.openProject }));
vi.mock('../src/core/editor/active-asset-store', () => ({ getActiveAssetContext: () => fake.activeEditor }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => scene }));
vi.mock('../src/core/thumbnails/thumbnail-content', () => ({ documentContentRoots: () => [{}] }));
vi.mock('../src/core/thumbnails/thumbnail-renderer', () => ({
  ThumbnailRenderer: class { render = fake.render; dispose() {} },
}));
vi.mock('../src/core/thumbnails/rv-thumbnail-encode', () => ({ encodeThumbnail: fake.encode }));
vi.mock('../src/plugins/mcp-bridge/rv-mcp-dialog-policy', () => ({ installMcpDialogPolicy: async () => () => {} }));

import { commandRegistry, CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { macroJobs } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import {
  ALREADY_RUNNING, DOCUMENT_CHANGED_REASON, NO_DOCUMENTS, READ_ONLY_PROJECT, UNSAVED_WORK,
  REGENERATE_DOCUMENT_THUMBNAILS_COMMAND as DOCUMENT_COMMAND, REGENERATE_THUMBNAILS_COMMAND as PROJECT_COMMAND,
  documentThumbnailsMenuState, dispatchRegenerateDocumentThumbnails, ensureThumbnailCommandsRegistered,
  invalidDocumentIds, unknownDocuments, unsavedDocument,
} from '../src/core/thumbnails/rv-thumbnail-regenerate-commands';
import {
  _resetRegenerateProgressForTest, beginRegenerateProgress, getRegenerateProgress, requestRegenerateCancel,
} from '../src/core/thumbnails/rv-thumbnail-regenerate-progress';
import { writeDocumentThumbnail } from '../src/core/thumbnails/rv-thumbnail-write';

const store = {
  getProject: () => fake.project, getBackend: () => fake.backend,
  getBundledRegistry: () => ({ get: () => undefined }), hasUnsavedWork: () => fake.unsaved,
  setDocumentThumbnail: fake.setPointer,
};
const scene = {
  documentIdentity: () => ({ kind: 'document', documentId: fake.documentId }),
  getSnapshot: () => ({ dirty: fake.dirty, transient: false, draft: null }),
  openDocument: fake.openDocument,
};
let viewer: ReturnType<typeof makeViewer>;
let registry: CommandRegistry;

function makeViewer() {
  return {
    renderer: {}, scene: {} as never, loadGeneration: 1, whenSceneReady: fake.sceneReady,
    modes: {
      activeMode: 'hmi', list: () => [{ id: 'hmi' }, { id: 'editor' }],
      setMode(id: string) { this.activeMode = id; },
      switchMode: vi.fn(async (id: string) => { viewer.modes.activeMode = id; return true; }),
      requestMode: vi.fn(async (id: string) => { viewer.modes.activeMode = id; return true; }),
    },
  };
}

function install(id: string, kind = 'folder', writable = true) {
  const project = { id, name: id, documents: [
    { id: 'a', name: 'Alpha', path: 'a.glb', thumbnail: '.thumbnails/a.11111111.webp' },
    { id: 'b', name: 'Beta', path: 'b.glb' },
  ] } as RvProject;
  const backend = { kind, writable, writeDocument: vi.fn(async () => {}), deleteDocument: vi.fn(async () => {}) } as unknown as ProjectBackend;
  fake.projects.set(id, project); fake.backends.set(id, backend);
  return { project, backend };
}

function execute(ids: unknown = ['a'], projectId = 'A', signal?: AbortSignal) {
  return registry.execute(DOCUMENT_COMMAND, { projectId, documentIds: ids }, { viewer: viewer as never, origin: 'mcp', signal });
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.projects.clear(); fake.backends.clear(); fake.linked = [];
  const a = install('A', 'browser');
  fake.project = a.project; fake.backend = a.backend;
  fake.documentId = 'a'; fake.dirty = false; fake.unsaved = false; fake.activeEditor = null;
  fake.resolve.mockResolvedValue({ kind: 'ready', dir: {} });
  fake.manifest.mockImplementation(async () => ({ project: fake.projects.get('B') }));
  fake.openProject.mockImplementation(async (target, deps) => {
    const current = deps.currentProject();
    if (current?.id === target.projectId && current.backend === target.backend) return 'already-open';
    fake.project = fake.projects.get(target.projectId)!;
    fake.backend = fake.backends.get(target.projectId)!;
    return 'opened';
  });
  fake.openDocument.mockImplementation(async (id: string) => { fake.documentId = id; viewer.loadGeneration++; });
  fake.setPointer.mockResolvedValue(undefined);
  fake.sceneReady.mockResolvedValue(undefined);
  fake.render.mockResolvedValue({ getContext: () => ({ getImageData: () => ({ data: [0, 0, 0, 255] }) }) });
  fake.encode.mockResolvedValue({ bytes: new Uint8Array([1]), hash8: '12345678', ext: 'webp' });
  viewer = makeViewer();
  registry = new CommandRegistry(); ensureThumbnailCommandsRegistered(registry);
  _resetRegenerateProgressForTest();
});

afterEach(() => { vi.restoreAllMocks(); _resetRegenerateProgressForTest(); macroJobs._resetForTest(); });

describe('document thumbnail rule and registry views', () => {
  it.each([undefined, [], null])('refuses absent/empty ids: %s', async ids => {
    // undefined at the public boundary, rather than execute() defaulting it.
    const result = await registry.execute(DOCUMENT_COMMAND, { projectId: 'A', documentIds: ids }, { viewer: viewer as never, origin: 'mcp' });
    expect(result).toMatchObject({ ok: false, reason: Array.isArray(ids) ? NO_DOCUMENTS : invalidDocumentIds });
    expect(fake.openProject).not.toHaveBeenCalled();
  });

  it('names a missing project/selection, read-only project and unknown rows', async () => {
    expect(await execute(['a'], '')).toMatchObject({ ok: false, reason: NO_DOCUMENTS });
    (fake.backend as { writable: boolean }).writable = false;
    expect(await execute()).toMatchObject({ ok: false, reason: READ_ONLY_PROJECT });
    (fake.backend as { writable: boolean }).writable = true;
    expect(await execute(['missing'])).toMatchObject({ ok: false, reason: unknownDocuments(['missing']) });
  });

  it('uses the document name for dirty in-place targets; permits other unsaved work only in place', async () => {
    fake.unsaved = true; fake.dirty = true;
    expect(await execute()).toMatchObject({ ok: false, reason: unsavedDocument('Alpha') });
    fake.dirty = false;
    expect(registry.enabled(DOCUMENT_COMMAND, { projectId: 'A', documentIds: ['a'] }, viewer as never)).toBe(true);
    expect(await execute(['a', 'b'])).toMatchObject({ ok: false, reason: UNSAVED_WORK });
  });

  it('menu tooltip equals the registry refusal, and dispatch uses the same command', async () => {
    beginRegenerateProgress({ id: 'A', name: 'A' }, () => {});
    const args = { projectId: 'A', documentIds: ['a'] };
    expect(documentThumbnailsMenuState('A', ['a'], viewer as never, registry)).toEqual(registry.enabled(DOCUMENT_COMMAND, args, viewer as never));
    expect(await dispatchRegenerateDocumentThumbnails('A', ['a'], viewer as never, registry)).toMatchObject({ ok: false, reason: ALREADY_RUNNING });
  });

  it('advertises the long-running cancellable file command with string array args', () => {
    expect(registry.get(DOCUMENT_COMMAND)).toMatchObject({ timeoutMs: 1_800_000, cancellable: true, scope: 'none', argsSchema: { projectId: 'string', documentIds: 'string[]' } });
    for (const id of [PROJECT_COMMAND, DOCUMENT_COMMAND]) expect(registry.get(id)?.toolClass, id).toBe('file');
  });
});

describe('validation before a linked project is opened (F9)', () => {
  beforeEach(() => { install('B'); fake.linked = [{ id: 'B', name: 'B' }]; });

  it.each([
    { ids: ['absent', 'other'], reason: unknownDocuments(['absent', 'other']), reads: 1 },
    { ids: ['a', 7], reason: invalidDocumentIds, reads: 0 },
    { ids: Array.from({ length: 501 }, () => 'a'), reason: invalidDocumentIds, reads: 0 },
  ])('refuses $reason without changing project, document or mode', async ({ ids, reason, reads }) => {
    const project = fake.project; const backend = fake.backend;
    expect(await execute(ids, 'B')).toMatchObject({ ok: false, reason });
    expect(fake.manifest).toHaveBeenCalledTimes(reads);
    expect(fake.openProject).not.toHaveBeenCalled(); expect(fake.openDocument).not.toHaveBeenCalled();
    expect(fake.project).toBe(project); expect(fake.backend).toBe(backend);
    expect(fake.documentId).toBe('a'); expect(viewer.modes.activeMode).toBe('hmi');
  });
});

describe('foreign project thumbnail restoration (LOP #638)', () => {
  beforeEach(() => { install('B'); fake.linked = [{ id: 'B', name: 'B' }]; });

  function regenerate(projectId = 'B') {
    return registry.execute(PROJECT_COMMAND, { projectId }, { viewer: viewer as never, origin: 'mcp' });
  }

  it('returns to project A and its document A1 after regenerating B', async () => {
    fake.projects.get('A')!.documents![0]!.id = 'A1';
    fake.documentId = 'A1';
    expect(await regenerate()).toMatchObject({
      ok: true, value: { written: 2, switchedProject: true, restored: true },
    });
    expect(fake.project?.id).toBe('A'); expect(fake.backend?.kind).toBe('browser');
    expect(fake.documentId).toBe('A1');
    expect(fake.openProject.mock.calls.map(c => c[0])).toEqual([
      { projectId: 'B', backend: 'folder' }, { projectId: 'A', backend: 'browser' },
    ]);
    expect(fake.openDocument).toHaveBeenLastCalledWith('A1', { background: true });
  });

  it('does not reopen the project when regenerating the open project', async () => {
    const result = await regenerate('A');
    expect(result).toMatchObject({ ok: true, value: { switchedProject: false, written: 2 } });
    if (result.ok) expect(result.value).not.toHaveProperty('restored');
    expect(fake.openProject).not.toHaveBeenCalled();
    expect(fake.project?.id).toBe('A'); expect(fake.documentId).toBe('a');
    expect(fake.openDocument.mock.calls.map(c => c[0])).toEqual(['a', 'b', 'a']);
  });

  it('reports a restore refusal without throwing or retrying', async () => {
    fake.openProject.mockImplementationOnce(async () => {
      fake.project = fake.projects.get('B')!; fake.backend = fake.backends.get('B')!;
      return 'opened';
    }).mockResolvedValueOnce('denied');
    expect(await regenerate()).toMatchObject({
      ok: true, value: { written: 2, switchedProject: true, restored: {
        reason: 'The previous project could not be restored: folder access was not granted.',
      } },
    });
    expect(fake.openProject).toHaveBeenCalledTimes(2);
    expect(fake.project?.id).toBe('B');
    expect(getRegenerateProgress()).toMatchObject({ running: false, error: expect.stringContaining('folder access was not granted') });
  });

  it('returns to A even when the run fails after switching to B', async () => {
    viewer.modes.activeMode = 'editor';
    viewer.modes.switchMode.mockRejectedValueOnce(new Error('prepare failed'));
    expect(await regenerate()).toMatchObject({
      ok: false, reason: 'prepare failed', details: { switchedProject: true, restored: true },
    });
    expect(fake.project?.id).toBe('A'); expect(fake.documentId).toBe('a');
  });

  it('reports both a run failure and a restore refusal', async () => {
    viewer.modes.activeMode = 'editor';
    viewer.modes.switchMode.mockRejectedValueOnce(new Error('prepare failed'));
    fake.openProject.mockImplementationOnce(async () => {
      fake.project = fake.projects.get('B')!; fake.backend = fake.backends.get('B')!;
      return 'opened';
    }).mockResolvedValueOnce('cancelled');
    expect(await regenerate()).toMatchObject({
      ok: false, reason: 'prepare failed', details: { switchedProject: true, restored: {
        reason: 'The previous project could not be restored: opening it was cancelled.',
      } },
    });
    expect(fake.openProject).toHaveBeenCalledTimes(2);
  });

  it('restores A after the switched project opens read-only and regeneration is refused', async () => {
    (fake.backends.get('B') as { writable: boolean }).writable = false;
    expect(await regenerate()).toMatchObject({
      ok: false, reason: READ_ONLY_PROJECT, details: { switchedProject: true, restored: true },
    });
    expect(fake.project?.id).toBe('A'); expect(fake.documentId).toBe('a');
    expect(fake.render).not.toHaveBeenCalled();
  });

  it('restores A after cancellation', async () => {
    fake.openDocument.mockImplementation(async (id: string) => {
      fake.documentId = id;
      if (fake.project?.id === 'B') requestRegenerateCancel();
    });
    expect(await regenerate()).toMatchObject({
      ok: true, value: { cancelled: true, processed: 1, switchedProject: true, restored: true },
    });
    expect(fake.project?.id).toBe('A'); expect(fake.documentId).toBe('a');
  });

  it('never switches away from unsaved work before regeneration', async () => {
    fake.unsaved = true;
    expect(await regenerate()).toMatchObject({ ok: false, reason: UNSAVED_WORK });
    expect(fake.openProject).not.toHaveBeenCalled(); expect(fake.openDocument).not.toHaveBeenCalled();
  });

  it('keeps new unsaved work instead of discarding it during restoration', async () => {
    fake.encode.mockImplementationOnce(async () => {
      fake.unsaved = true;
      requestRegenerateCancel();
      return { bytes: new Uint8Array([1]), hash8: '12345678', ext: 'webp' };
    });
    expect(await regenerate()).toMatchObject({
      ok: true, value: { switchedProject: true, restored: { reason: expect.stringContaining('unsaved changes') } },
    });
    expect(fake.project?.id).toBe('B'); expect(fake.unsaved).toBe(true);
    expect(fake.openProject).toHaveBeenCalledTimes(1); expect(fake.openDocument).toHaveBeenCalledTimes(1);
  });

  it('reports a missing original document instead of claiming restoration succeeded', async () => {
    fake.encode.mockImplementationOnce(async () => {
      fake.projects.get('A')!.documents = [];
      return { bytes: new Uint8Array([1]), hash8: '12345678', ext: 'webp' };
    });
    expect(await regenerate()).toMatchObject({
      ok: true, value: { switchedProject: true, restored: { reason: 'The previous document "a" is no longer in the project.' } },
    });
    expect(fake.project?.id).toBe('A'); expect(fake.openProject).toHaveBeenCalledTimes(2);
  });

  it('reports a document reopen failure without retrying', async () => {
    fake.openDocument.mockImplementation(async (id: string) => {
      if (fake.project?.id === 'A') throw new Error('A1 could not be read');
      fake.documentId = id;
    });
    expect(await regenerate()).toMatchObject({
      ok: true, value: { switchedProject: true, restored: { reason: 'A1 could not be read' } },
    });
    expect(fake.openDocument).toHaveBeenCalledTimes(3);
  });

  it('does not restore a workspace when no project was open before the run', async () => {
    fake.project = null; fake.backend = null;
    expect(await regenerate()).toMatchObject({
      ok: true, value: { switchedProject: true, restored: true },
    });
    expect(store.getProject()?.id).toBe('B');
    expect(fake.openProject).toHaveBeenCalledTimes(1);
    expect(fake.openDocument.mock.calls.map(c => c[0])).toEqual(['a', 'b']);
  });
});

describe('project and workspace restoration (F10)', () => {
  beforeEach(() => { install('B'); fake.linked = [{ id: 'B', name: 'B' }]; });

  it.each([DOCUMENT_COMMAND, PROJECT_COMMAND])('restores A after %s in B succeeds or is cancelled', async command => {
    fake.openDocument.mockImplementation(async (id: string) => {
      fake.documentId = id;
      if (fake.project?.id === 'B') requestRegenerateCancel();
    });
    const result = await registry.execute(command, { projectId: 'B', documentIds: ['b', 'a', 'b'] }, { viewer: viewer as never, origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { processed: 1, written: 1, cancelled: true } });
    expect(fake.project?.id).toBe('A'); expect(fake.backend?.kind).toBe('browser'); expect(fake.documentId).toBe('a');
    expect(fake.openProject.mock.calls.map(c => c[0])).toEqual([{ projectId: 'B', backend: 'folder' }, { projectId: 'A', backend: 'browser' }]);
    expect(fake.backend?.writeDocument).not.toHaveBeenCalled();
    expect(fake.backends.get('B')?.writeDocument).toHaveBeenCalledTimes(1);
  });

  it('deduplicates ids, writes in manifest order, and restores on success', async () => {
    expect(await execute(['b', 'a', 'b'], 'B')).toMatchObject({ ok: true, value: { total: 2, written: 2 } });
    expect(fake.openDocument.mock.calls.map(c => c[0])).toEqual(['a', 'b', 'a']);
    expect(fake.project?.id).toBe('A');
  });

  it('opens the linked copy and restores the bundled backend when both share a project id', async () => {
    const bundled = install('A', 'bundled', false);
    const folder = install('A', 'folder');
    fake.project = bundled.project; fake.backend = bundled.backend;
    fake.linked = [{ id: 'A', name: 'A' }];
    fake.manifest.mockResolvedValue({ project: folder.project });
    fake.openProject.mockImplementation(async target => {
      const chosen = target.backend === 'bundled' ? bundled : folder;
      fake.project = chosen.project; fake.backend = chosen.backend;
      return 'opened';
    });
    expect(await execute()).toMatchObject({ ok: true, value: { written: 1 } });
    expect(fake.openProject.mock.calls.map(c => c[0])).toEqual([
      { projectId: 'A', backend: 'folder' }, { projectId: 'A', backend: 'bundled' },
    ]);
    expect(folder.backend.writeDocument).toHaveBeenCalledTimes(1);
    expect(bundled.backend.writeDocument).not.toHaveBeenCalled();
    expect(fake.backend).toBe(bundled.backend);
    expect(getRegenerateProgress().presentation).toBe('dialog');
  });

  it.each([DOCUMENT_COMMAND, PROJECT_COMMAND])('restores after %s partially opens and fails', async command => {
    const normal = fake.openProject.getMockImplementation()!;
    fake.openProject.mockImplementation(async (target, deps) => {
      const result = await normal(target, deps);
      return target.projectId === 'B' ? 'failed' : result;
    });
    expect(await registry.execute(command, { projectId: 'B', documentIds: ['a'] }, { viewer: viewer as never, origin: 'mcp' })).toMatchObject({ ok: false });
    expect(fake.project?.id).toBe('A'); expect(fake.documentId).toBe('a');
  });

  it('restores project, document and editor mode after prepare throws', async () => {
    viewer.modes.activeMode = 'editor';
    viewer.modes.switchMode.mockImplementationOnce(async () => { viewer.modes.activeMode = 'hmi'; throw new Error('park failed'); });
    expect(await execute(['a'], 'B')).toMatchObject({ ok: false, reason: 'park failed' });
    expect(fake.project?.id).toBe('A'); expect(fake.documentId).toBe('a'); expect(viewer.modes.activeMode).toBe('editor');
  });
});

it('MCP returns a job immediately and its cancellation stops between documents', async () => {
  ensureThumbnailCommandsRegistered(commandRegistry);
  let release!: () => void;
  fake.sceneReady.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const tools = new McpCommandTools(() => viewer as never);
  const answer = JSON.parse(await tools.webExecute(DOCUMENT_COMMAND, JSON.stringify({ projectId: 'A', documentIds: ['a', 'b'] })));
  expect(answer).toMatchObject({ jobId: expect.any(String), reason: 'long-running command', poll: 'web_macro_status' });
  await vi.waitFor(() => expect(fake.sceneReady).toHaveBeenCalled(), { timeout: 3000 });
  const job = macroJobs.get(answer.jobId)!;
  expect(macroJobs.cancel(job.id)).toBe(true);
  job.abort!.abort();
  release();
  await vi.waitFor(() => expect(job.state).toBe('cancelled'), { timeout: 3000 });
  expect(getRegenerateProgress()).toMatchObject({ total: 2, done: 1, written: 1, cancelled: true });
  expect(fake.openDocument.mock.calls.map(c => c[0])).toEqual(['a', 'a']);
  expect(fake.backend?.writeDocument).toHaveBeenCalledTimes(1);
});

describe('in-place rendering and stale writes (F6/F11/F11a/F12/F13)', () => {
  it('writes once without open/restore and reports silently', async () => {
    expect(await execute(['a', 'a'])).toMatchObject({ ok: true, value: { total: 1, written: 1 } });
    expect(fake.render).toHaveBeenCalledTimes(1); expect(fake.openProject).not.toHaveBeenCalled(); expect(fake.openDocument).not.toHaveBeenCalled();
    expect(getRegenerateProgress()).toMatchObject({ presentation: 'silent', finished: true, total: 1, written: 1 });
  });

  it.each(['editor', 'nested'])('uses the loop for an %s workspace', async kind => {
    if (kind === 'editor') viewer.modes.activeMode = 'editor';
    else fake.activeEditor = { doc: { draftFrame: { occurrenceChain: ['child'] } } };
    expect(await execute()).toMatchObject({ ok: true });
    expect(fake.openDocument.mock.calls.map(c => c[0])).toEqual(['a', 'a']);
    expect(getRegenerateProgress().presentation).toBe('dialog');
    if (kind === 'editor') expect(viewer.modes.switchMode).toHaveBeenCalledWith('hmi');
  });

  it('returns a failure to the caller when the writer returns null', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fake.render.mockResolvedValue(null);
    expect(await execute()).toMatchObject({ ok: false, reason: expect.stringContaining('Nothing could be rendered') });
    expect(getRegenerateProgress()).toMatchObject({ presentation: 'silent', finished: true, error: expect.stringContaining('Nothing could be rendered') });
    expect(fake.openDocument).not.toHaveBeenCalled();
  });

  it('returns thrown rendering failures to the caller', async () => {
    fake.sceneReady.mockImplementationOnce(async () => { throw new Error('ready failed'); });
    fake.render.mockRejectedValueOnce(new Error('render failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await execute()).toMatchObject({ ok: false });
    expect(getRegenerateProgress().error).toBeTruthy();
  });

  it.each(['project', 'backend', 'document', 'generation'])('aborts a %s switch during scene readiness without capture, writes or deletes', async change => {
    const backend = fake.backend!;
    fake.sceneReady.mockImplementationOnce(async () => {
      if (change === 'project') fake.project = install('B').project;
      if (change === 'backend') fake.backend = install('B').backend;
      if (change === 'document') fake.documentId = 'b';
      if (change === 'generation') viewer.loadGeneration++;
    });
    expect(await execute()).toMatchObject({ ok: false, reason: DOCUMENT_CHANGED_REASON });
    expect(fake.render).not.toHaveBeenCalled(); expect(backend.writeDocument).not.toHaveBeenCalled();
    expect(fake.setPointer).not.toHaveBeenCalled(); expect(backend.deleteDocument).not.toHaveBeenCalled();
  });

  it.each(['project', 'document'])('preserves previous thumbnail when the %s changes during encoding', async change => {
    const backend = fake.backend!;
    fake.encode.mockImplementationOnce(async () => {
      if (change === 'project') fake.project = install('B').project;
      else fake.documentId = 'b';
      return { bytes: new Uint8Array([1]), hash8: '12345678', ext: 'webp' };
    });
    expect(await execute()).toMatchObject({ ok: false, reason: DOCUMENT_CHANGED_REASON });
    expect(backend.writeDocument).not.toHaveBeenCalled(); expect(backend.deleteDocument).not.toHaveBeenCalled(); expect(fake.setPointer).not.toHaveBeenCalled();
    expect(fake.projects.get('A')!.documents![0]!.thumbnail).toBe('.thumbnails/a.11111111.webp');
  });

  it('never commits a pointer into a project that replaced the sidecar target', async () => {
    const backend = fake.backend!;
    vi.mocked(backend.writeDocument).mockImplementationOnce(async () => { fake.project = install('B').project; return {} as never; });
    expect(await writeDocumentThumbnail({ viewer, store, backend, documentId: 'a', projectId: 'A' })).toBeNull();
    expect(fake.setPointer).not.toHaveBeenCalled(); expect(backend.deleteDocument).not.toHaveBeenCalled();
  });
});

describe('lazy import joins', () => {
  afterEach(() => { vi.doUnmock('../src/core/thumbnails/rv-thumbnail-regenerate'); vi.resetModules(); });

  it.each([DOCUMENT_COMMAND, PROJECT_COMMAND])('restores the previous project when %s cannot import the loop', async command => {
    install('B'); fake.linked = [{ id: 'B', name: 'B' }];
    vi.resetModules();
    vi.doMock('../src/core/thumbnails/rv-thumbnail-regenerate', () => { throw new Error('loop import failed'); });
    const commands = await import('../src/core/thumbnails/rv-thumbnail-regenerate-commands');
    const fresh = new CommandRegistry(); commands.ensureThumbnailCommandsRegistered(fresh);
    // Vitest wraps a rejected import factory in its own module-loading error.
    expect(await fresh.execute(command, { projectId: 'B', documentIds: ['a'] }, { viewer: viewer as never, origin: 'mcp' })).toMatchObject({ ok: false, reason: expect.any(String) });
    expect(fake.project?.id).toBe('A'); expect(fake.documentId).toBe('a');
    expect(fake.render).not.toHaveBeenCalled();
  });

  it.each(['generation', 'document'])('captures %s before the lazy import', async change => {
    vi.resetModules();
    vi.doMock('../src/core/thumbnails/rv-thumbnail-regenerate', async () => {
      const actual = await vi.importActual('../src/core/thumbnails/rv-thumbnail-regenerate');
      if (change === 'generation') viewer.loadGeneration++;
      else fake.documentId = 'b';
      return actual;
    });
    const commands = await import('../src/core/thumbnails/rv-thumbnail-regenerate-commands');
    const fresh = new CommandRegistry(); commands.ensureThumbnailCommandsRegistered(fresh);
    expect(await fresh.execute(DOCUMENT_COMMAND, { projectId: 'A', documentIds: ['a'] }, { viewer: viewer as never, origin: 'mcp' })).toMatchObject({ ok: false, reason: DOCUMENT_CHANGED_REASON });
    expect(fake.render).not.toHaveBeenCalled(); expect(fake.setPointer).not.toHaveBeenCalled(); expect(fake.openDocument).not.toHaveBeenCalled();
  });
});
