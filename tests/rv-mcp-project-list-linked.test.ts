// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * §9.6 — `web_project_list` / `web_project_open` on the LINKED list (plan-743).
 *
 * The contract an agent depends on is `slug`: prompts and workflows written
 * against `web_project_list` match on it, and the workspace engine that used to
 * derive it from the manifest is gone. It now comes off the stored row, so this
 * file pins that it is still there — and that neither tool ever spends a
 * permission prompt, because an MCP call has no user gesture to pay one with.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { LinkedProjectEntry } from '../src/core/project/rv-project-linked';
import type { ProjectSwitchUnloadOutcome } from '../src/core/hmi/scene/scene-store';

// ─── Doubles ────────────────────────────────────────────────────────────

const readyFields = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('../src/plugins/mcp-bridge/rv-mcp-scene-ready', () => ({ sceneReadyFields: () => readyFields() }));

let LINKED: LinkedProjectEntry[] = [];
let OPEN: { id: string; name: string } | null = null;
let GRANTED = true;
const openedDirs: unknown[] = [];
const requestPermission = vi.fn();

vi.mock('../src/core/project/rv-project-linked', () => ({
  listLinkedProjects: async () => LINKED,
  readLinkedProjects: () => LINKED,
}));

/** The adopted backend: a new object per successful open, like `_adoptProject`. */
let BACKEND: { kind: string; writable: boolean } | null = { kind: 'folder', writable: true };
let UNSAVED = false;
let UNPERSISTED = false;
let OPEN_SUCCEEDS = true;
let OPEN_ERROR: Error | null = null;

vi.mock('../src/core/project/project-store', () => ({
  getProjectStore: () => ({
    getProject: () => OPEN,
    getBackend: () => BACKEND,
    hasUnsavedWork: () => UNSAVED,
    hasUnpersistedWork: () => UNPERSISTED,
    rescanDocuments: async () => {},
    openProjectFolder: async (dir: unknown) => {
      openedDirs.push(dir);
      if (OPEN_ERROR) throw OPEN_ERROR;
      if (!OPEN_SUCCEEDS) return false;
      BACKEND = { kind: 'folder', writable: true };
      return true;
    },
  }),
}));

// The scene store the unload reaches — the double records what it was asked.
const unloadCalls = vi.fn(async (): Promise<ProjectSwitchUnloadOutcome> => ({ unloaded: true, previousDoc: 'doc_old' }));
const cancelAutosave = vi.fn(() => true);
// `force=true` with the editor open discards its unsaved changes through the
// editor tools (the same discard as web_editor_close ifDirty=discard).
const discardEditor = vi.fn(async (): Promise<string | null> => null);
vi.mock('../src/plugins/mcp-bridge/rv-mcp-editor-tools', () => ({
  McpEditorTools: class { discardForProjectSwitch = discardEditor; },
}));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => ({
    unloadForProjectSwitch: unloadCalls,
    cancelPendingAutosave: cancelAutosave,
  }),
}));

vi.mock('../src/core/engine/rv-local-filesystem', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/engine/rv-local-filesystem')>(),
  projectHandleKey: (id: string) => `projectfolder:${id}`,
  getFolderHandle: async (key: string, opts: { prompt?: boolean }) => {
    // The tools must never ask for a prompt; a spy on the option is the only
    // way to catch a regression that would hang the call on a browser dialog.
    if (opts?.prompt) requestPermission(key);
    return GRANTED ? ({ name: `dir-for-${key}` } as unknown) : null;
  },
}));

const entry = (over: Partial<LinkedProjectEntry> & { id: string }): LinkedProjectEntry => ({
  name: over.id,
  slug: over.id,
  folderName: over.id,
  linkedAt: '2025-01-01T00:00:00.000Z',
  ...over,
});

async function tools() {
  const { McpProjectTools } = await import('../src/plugins/mcp-bridge/rv-mcp-project-tools');
  return new McpProjectTools(() => undefined);
}

beforeEach(() => {
  LINKED = [];
  OPEN = null;
  GRANTED = true;
  BACKEND = { kind: 'folder', writable: true };
  UNSAVED = false;
  UNPERSISTED = false;
  OPEN_SUCCEEDS = true;
  OPEN_ERROR = null;
  readyFields.mockReset().mockResolvedValue({});
  openedDirs.length = 0;
  requestPermission.mockClear();
  unloadCalls.mockClear();
  cancelAutosave.mockClear();
  discardEditor.mockClear();
});

// ─── web_project_list ───────────────────────────────────────────────────

describe('web_project_list', () => {
  it('filters by manifest kind with the same No kind behavior as the dashboard', async () => {
    LINKED = [entry({ id: 'lib', kind: 'library' }), entry({ id: 'customer', kind: 'customer' }),
      entry({ id: 'demo', kind: 'demo' }), entry({ id: 'internal', kind: 'internal' }),
      entry({ id: 'examples', kind: 'examples' }), entry({ id: 'missing' }), entry({ id: 'future', kind: 'future' })];
    const t = await tools();
    for (const kind of ['library', 'customer', 'demo', 'internal', 'examples']) {
      expect(JSON.parse(await t.webProjectList(kind)).projects.map((p: { id: string }) => p.id)).toEqual([kind === 'library' ? 'lib' : kind]);
    }
    expect(JSON.parse(await t.webProjectList('none')).projects.map((p: { id: string }) => p.id)).toEqual(['missing', 'future']);
    expect(JSON.parse(await t.webProjectList()).projects).toHaveLength(7);
    expect(JSON.parse(await t.webProjectList('other')).error).toContain('Unknown project kind');
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('reports slug, name, folderName, id and current from the linked list', async () => {
    LINKED = [
      entry({ id: 'prj_a', name: 'Line A', slug: 'line-a', folderName: 'lineA', kind: 'library' }),
      entry({ id: 'prj_b', name: 'Line B', slug: 'line-b', folderName: 'lineB' }),
    ];
    OPEN = { id: 'prj_b', name: 'Line B' };

    const json = JSON.parse(await (await tools()).webProjectList());

    expect(json.projects).toEqual([
      { slug: 'line-a', name: 'Line A', folderName: 'lineA', id: 'prj_a', kind: 'library', current: false },
      { slug: 'line-b', name: 'Line B', folderName: 'lineB', id: 'prj_b', kind: null, current: true },
    ]);
    expect(json.current).toMatchObject({ id: 'prj_b', name: 'Line B', writable: true });
  });

  it('never asks for a permission prompt', async () => {
    LINKED = [entry({ id: 'prj_a' })];
    await (await tools()).webProjectList();
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('points an empty list at Add rather than at a workspace', async () => {
    const json = JSON.parse(await (await tools()).webProjectList());
    expect(json.projects).toEqual([]);
    expect(json.hint).toContain('Add');
    expect(json.hint.toLowerCase()).not.toContain('workspace');
  });
});

// ─── web_project_open ───────────────────────────────────────────────────

describe('web_project_open', () => {
  beforeEach(() => {
    LINKED = [entry({ id: 'prj_a', name: 'Line A', slug: 'line-a', folderName: 'line_A' })];
  });

  it('superseded during scene readiness answers opened:false', async () => {
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    readyFields.mockImplementationOnce(async () => { entered(); await held; return {}; });
    const opening = (await tools()).webProjectOpen('line-a', false);
    try {
      await ready;
      const { documentOpenContext } = await import('../src/core/engine/rv-document-open');
      documentOpenContext('winner');
      release();
      expect(JSON.parse(await opening)).toEqual({ opened: false, superseded: true });
    } finally { release(); }
  });

  it('a project load failure answers an error', async () => {
    OPEN_ERROR = new Error('manifest unavailable');
    expect(JSON.parse(await (await tools()).webProjectOpen('line-a', false)))
      .toMatchObject({ opened: false, error: 'manifest unavailable' });
    expect(readyFields).not.toHaveBeenCalled();
  });

  it('a readiness failure answers an error', async () => {
    readyFields.mockRejectedValueOnce(new Error('project readiness rejected'));
    expect(JSON.parse(await (await tools()).webProjectOpen('line-a', false)))
      .toMatchObject({ opened: false, error: 'project readiness rejected' });
  });

  it.each([
    ['slug', 'line-a'],
    ['name', 'Line A'],
    ['folderName', 'line_A'],
    ['id', 'prj_a'],
  ])('matches on %s', async (_what, wanted) => {
    const json = JSON.parse(await (await tools()).webProjectOpen(wanted, false));
    expect(json.opened).toBe(true);
    expect(openedDirs).toHaveLength(1);
  });

  it('reports a lapsed grant as an actionable error and does not prompt', async () => {
    GRANTED = false;

    const json = JSON.parse(await (await tools()).webProjectOpen('line-a', false));

    expect(json.error).toContain('lapsed');
    expect(json.remedy).toContain('dashboard');
    expect(requestPermission).not.toHaveBeenCalled();
    expect(openedDirs).toHaveLength(0);
  });

  it('names the linked list, not a workspace, when nothing matches', async () => {
    const { documentOpenContext, owns } = await import('../src/core/engine/rv-document-open');
    const loading = documentOpenContext('loading');
    const json = JSON.parse(await (await tools()).webProjectOpen('nope', false));
    expect(owns(loading)).toBe(true);
    expect(json.error).toContain('linked project');
    expect(json.available).toEqual(['line-a']);
  });
});

// ─── web_project_open unloads the model it left (decision 2026-11-13) ──

describe('web_project_open — unload on switch', () => {
  beforeEach(() => {
    LINKED = [entry({ id: 'prj_a', name: 'Line A', slug: 'line-a', folderName: 'line_A' })];
    OPEN = { id: 'prj_other', name: 'Other' };
  });

  it('a successful switch unloads the previous model and says so', async () => {
    const json = JSON.parse(await (await tools()).webProjectOpen('line-a', false));

    expect(json.opened).toBe(true);
    expect(unloadCalls).toHaveBeenCalledTimes(1);
    expect(json.unloaded).toBe(true);
    expect(json.previousDoc).toBe('doc_old');
  });

  it('a failed switch keeps the model', async () => {
    OPEN_SUCCEEDS = false;

    const json = JSON.parse(await (await tools()).webProjectOpen('line-a', false));

    expect(json.opened).toBe(false);
    expect(unloadCalls).not.toHaveBeenCalled();
    expect(json.unloaded).toBe(false);
  });

  it.each([
    ['dirty (the dashboard dialog\'s own question)', () => { UNSAVED = true; }],
    ['an armed autosave', () => { UNPERSISTED = true; }],
  ])('refuses on unsaved work — %s — and keeps the model', async (_what, arm) => {
    arm();

    const json = JSON.parse(await (await tools()).webProjectOpen('line-a', false));

    expect(json.error).toContain('unsaved work');
    expect(json.unloaded).toBe(false);
    expect(openedDirs).toHaveLength(0);
    expect(unloadCalls).not.toHaveBeenCalled();
  });

  it('force=true drops the pending autosave BEFORE the switch, then unloads', async () => {
    UNSAVED = true;
    const order: string[] = [];
    cancelAutosave.mockImplementationOnce(() => { order.push('cancel'); return true; });
    unloadCalls.mockImplementationOnce(async () => {
      order.push(`unload after ${openedDirs.length} open`);
      return { unloaded: true, previousDoc: null };
    });

    const json = JSON.parse(await (await tools()).webProjectOpen('line-a', true));

    expect(json.opened).toBe(true);
    expect(json.forced).toBe(true);
    expect(order).toEqual(['cancel', 'unload after 1 open']);
  });

  it('re-opening the OPEN project unloads nothing', async () => {
    OPEN = { id: 'prj_a', name: 'Line A' };

    const json = JSON.parse(await (await tools()).webProjectOpen('line-a', false));

    expect(json.unchanged).toBe(true);
    expect(unloadCalls).not.toHaveBeenCalled();
  });

  /** A viewer in the asset editor; leaving it goes to the first non-editor mode. */
  function editorViewer() {
    const modes = {
      activeMode: 'editor' as string,
      list: () => [{ id: 'hmi' }, { id: 'editor' }],
      runExitGuards: vi.fn(async () => true),
      setMode: vi.fn((id: string) => { modes.activeMode = id; }),
    };
    return { modes };
  }

  it('closes an open asset editor (no prompt), then unloads (decision 2026-11-13)', async () => {
    const { McpProjectTools } = await import('../src/plugins/mcp-bridge/rv-mcp-project-tools');
    const viewer = editorViewer();
    const t = new McpProjectTools(() => viewer as never);

    const json = JSON.parse(await t.webProjectOpen('line-a', false));

    expect(json.opened).toBe(true);
    expect(json.editorClosed).toBe(true);
    expect(json.unloaded).toBe(true);
    expect(json.unloadSkipped).toBeUndefined();
    expect(viewer.modes.runExitGuards).not.toHaveBeenCalled();
    expect(viewer.modes.activeMode).toBe('hmi');
    expect(discardEditor).not.toHaveBeenCalled();
  });

  it('force=true discards the editor document first, then switches and closes it', async () => {
    UNSAVED = true;
    const { McpProjectTools } = await import('../src/plugins/mcp-bridge/rv-mcp-project-tools');
    const viewer = editorViewer();
    const t = new McpProjectTools(() => viewer as never);

    const json = JSON.parse(await t.webProjectOpen('line-a', true));

    expect(discardEditor).toHaveBeenCalledTimes(1);
    expect(json.opened).toBe(true);
    expect(json.editorClosed).toBe(true);
    expect(json.unloaded).toBe(true);
  });

  it('force=true refused by the editor (running test) switches nothing', async () => {
    UNSAVED = true;
    discardEditor.mockResolvedValueOnce('A test session is running — stop it first.');
    const { McpProjectTools } = await import('../src/plugins/mcp-bridge/rv-mcp-project-tools');
    const viewer = editorViewer();
    const t = new McpProjectTools(() => viewer as never);

    const json = JSON.parse(await t.webProjectOpen('line-a', true));

    expect(json.error).toContain('test session');
    expect(json.unloaded).toBe(false);
    expect(openedDirs).toHaveLength(0);
    expect(viewer.modes.activeMode).toBe('editor');
  });

  it('a failed switch keeps the editor open', async () => {
    OPEN_SUCCEEDS = false;
    const { McpProjectTools } = await import('../src/plugins/mcp-bridge/rv-mcp-project-tools');
    const viewer = editorViewer();
    const t = new McpProjectTools(() => viewer as never);

    const json = JSON.parse(await t.webProjectOpen('line-a', false));

    expect(json.opened).toBe(false);
    expect(json.editorClosed).toBeUndefined();
    expect(viewer.modes.activeMode).toBe('editor');
  });
});
