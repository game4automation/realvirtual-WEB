// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2401 Phase 2 — `document.openInEditor`: navigation through the ONE open chain
 * (`openProjectDocument`) with the explicit target mode `editor`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertOwns, type DocumentOpenContext } from '../src/core/engine/rv-document-open';

const state = {
  dirty: false,
  documents: [
    { id: 'doc_a', name: 'A', path: 'a.glb' },
    { id: 'doc_b', name: 'B', path: 'b.glb', modes: ['hmi'] },
  ] as Array<Record<string, unknown>>,
  calls: [] as string[],
  holds: new Map<string, Promise<void>>(),
  activeDocumentId: null as string | null,
  editorEntries: [] as string[],
  active: 'hmi',
  hasEditor: true,
  lockHeld: false,
};

vi.mock('../src/core/project/project-store', () => ({
  getProjectStore: () => ({
    getSnapshot: () => ({
      project: { id: 'prj', name: 'Project', kind: 'user' },
      backendKind: 'folder',
      documents: state.documents,
    }),
  }),
}));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => ({ getSnapshot: () => ({ dirty: state.dirty }) }),
}));
vi.mock('../src/core/hmi/document-nav-host', () => ({
  createDocumentNavHost: () => ({
    modes: fakeModes(),
    project: () => ({ id: 'prj', backend: 'folder', name: 'Project', isDemo: false, documents: state.documents }),
    openAsWorkingScene: async (id: string, _token: symbol | undefined, targetMode?: string, context?: DocumentOpenContext) => {
      state.calls.push(`open ${id} ${targetMode ?? '-'}`);
      await state.holds.get(id);
      if (context) assertOwns(context);
      state.activeDocumentId = id;
      if (targetMode) state.active = targetMode;
      if (targetMode === 'editor') state.editorEntries.push(id);
      return true;
    },
    notify: () => {},
  }),
}));

import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { dispatchOpenInEditor } from '../src/core/hmi/projects/document-open-in-editor-dispatch';
import {
  OPEN_IN_EDITOR_COMMAND, UNSAVED_SCENE, ensureOpenInEditorCommandRegistered,
} from '../src/core/hmi/projects/document-open-in-editor-command';
import {
  getOpenInEditorDirtyAsker, registerOpenInEditorDirtyAsker,
} from '../src/core/hmi/projects/document-open-in-editor-asker';
import { __resetOpenRecentInFlight, openProjectDocument } from '../src/core/hmi/projects/open-recent-entry';
import { chainDeps } from '../src/core/hmi/document-nav';
import { createDocumentNavHost } from '../src/core/hmi/document-nav-host';
import { ERR_DOCUMENT_CHANGED, ERR_EDITOR_UNAVAILABLE } from '../src/core/editor/rv-editor-guard-core';
import type { RVViewer } from '../src/core/rv-viewer';

function fakeModes() {
  const ids = ['hmi', 'editor'];
  return {
    get activeMode() { return state.active; },
    has: (id: string) => id === 'editor' ? state.hasEditor : ids.includes(id),
    list: () => [{ id: 'hmi' }, { id: 'editor' }],
    descriptor: (id: string) => id === 'editor' ? { runtime: 'detached' } : { runtime: 'attached' },
    setMode: (id: string) => { state.active = id; },
    runExitGuards: async (to: string) => { state.calls.push(`guard ${to}`); return true; },
    acquireSwitchLock: () => { if (state.lockHeld) return null; state.lockHeld = true; return Symbol('lock'); },
    releaseSwitchLock: () => { state.lockHeld = false; },
  };
}

function setup() {
  const registry = new CommandRegistry();
  ensureOpenInEditorCommandRegistered(registry);
  const viewer = { modes: fakeModes(), documentOpenId: 1, currentModelRoot: null } as unknown as RVViewer;
  return { registry, viewer };
}

const cleanups: Array<() => void> = [];
function registerAsker(ask: () => Promise<boolean>, canAsk = () => true) {
  const unregister = registerOpenInEditorDirtyAsker(ask, canAsk);
  cleanups.push(unregister);
  return unregister;
}

beforeEach(() => {
  Object.assign(state, { dirty: false, calls: [], active: 'hmi', hasEditor: true, lockHeld: false });
  state.holds.clear();
  state.activeDocumentId = null;
  state.editorEntries = [];
  state.documents = state.documents.filter(d => d.id !== 'doc_c');
  __resetOpenRecentInFlight();
});
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

describe('document.openInEditor (plan-2401 Phase 2)', () => {
  it.each(['document changed', 'aborted'] as const)('refuses after the lazy import when %s', async change => {
    const { registry, viewer } = setup();
    const controller = new AbortController();
    const pending = registry.execute(OPEN_IN_EDITOR_COMMAND, { documentId: 'doc_a' }, {
      origin: 'mcp', viewer, signal: controller.signal,
    });
    // execute reaches the eager implementation in this tick; its dynamic import yields.
    if (change === 'aborted') controller.abort();
    else Object.assign(viewer, { documentOpenId: 2 });
    expect(await pending).toMatchObject({ ok: false, reason: ERR_DOCUMENT_CHANGED });
    expect(state.calls).toEqual([]);
    expect((await dispatchOpenInEditor('doc_a', viewer, registry)).ok).toBe(true);
  });

  it.each([
    ['unknown', 'doc_a'],
    ['hmi', 'doc_c'],
  ])('the chain refuses explicit target %s without opening the document', async (targetMode, documentId) => {
    state.documents.push({ id: 'doc_c', path: 'c.glb', modes: ['editor'] });
    const deps = chainDeps(createDocumentNavHost(setup().viewer));
    expect(await openProjectDocument({ projectId: 'prj', backend: 'folder', projectName: 'P', documentId, targetMode }, {
      ...deps,
    })).toBe('bad-target');
    expect(state.calls).toEqual([]);
    // A refusal releases both the chain's in-flight flag and its switch lock.
    expect(await openProjectDocument({ projectId: 'prj', backend: 'folder', projectName: 'P', documentId: 'doc_b', targetMode: 'editor' }, deps)).toBe('opened');
  });

  it('the chain allows an authoring target for a document restricted to HMI', async () => {
    expect(await openProjectDocument({ projectId: 'prj', backend: 'folder', projectName: 'P', documentId: 'doc_b', targetMode: 'editor' },
      chainDeps(createDocumentNavHost(setup().viewer)))).toBe('opened');
    expect(state.calls).toContain('open doc_b editor');
  });

  it('opens from HMI in the editor, through the chain with the explicit target', async () => {
    const { registry, viewer } = setup();
    const r = await dispatchOpenInEditor('doc_a', viewer, registry);
    expect(r).toEqual({ ok: true, value: { status: 'opened', documentId: 'doc_a' } });
    expect(state.calls).toEqual(['guard editor', 'open doc_a editor']);
    expect(state.active).toBe('editor');
  });

  it('opens from the editor into another document: the editor is left and re-entered (park guard asked)', async () => {
    state.active = 'editor';
    const { registry, viewer } = setup();
    const r = await dispatchOpenInEditor('doc_a', viewer, registry);
    expect(r.ok).toBe(true);
    expect(state.calls).toEqual(['guard hmi', 'open doc_a editor']);
  });

  it('a document restricted to modes: ["hmi"] still opens in the editor (authoring modes are always allowed)', async () => {
    const { registry, viewer } = setup();
    expect(registry.enabled(OPEN_IN_EDITOR_COMMAND, { documentId: 'doc_b' }, viewer)).toBe(true);
    const r = await dispatchOpenInEditor('doc_b', viewer, registry);
    expect(r.ok).toBe(true);
    expect(state.calls).toContain('open doc_b editor');
  });

  it('is refused with a reason when the editor is not available; nothing opens', async () => {
    state.hasEditor = false;
    const { registry, viewer } = setup();
    expect(registry.enabled(OPEN_IN_EDITOR_COMMAND, { documentId: 'doc_a' }, viewer)).toEqual({ reason: ERR_EDITOR_UNAVAILABLE });
    const r = await dispatchOpenInEditor('doc_a', viewer, registry);
    expect(r).toMatchObject({ ok: false, kind: 'disabled', reason: ERR_EDITOR_UNAVAILABLE });
    expect(state.calls).toEqual([]);
  });

  it('refuses an unknown document and a missing id by name', async () => {
    const { registry, viewer } = setup();
    expect(registry.enabled(OPEN_IN_EDITOR_COMMAND, { documentId: 'nope' }, viewer)).toEqual({ reason: 'Unknown document: nope.' });
    expect(registry.enabled(OPEN_IN_EDITOR_COMMAND, { documentId: '' }, viewer)).toMatchObject({ reason: expect.stringContaining('documentId') });
  });

  it('dirty scene: cancelling the dirty question opens nothing', async () => {
    state.dirty = true;
    registerAsker(async () => false);
    const { registry, viewer } = setup();
    const r = await dispatchOpenInEditor('doc_a', viewer, registry);
    expect(r).toEqual({ ok: true, value: { status: 'dirty-cancelled', documentId: 'doc_a' } });
    expect(state.calls).toEqual([]);
    expect(state.active).toBe('hmi');
  });

  it('dirty scene, confirmed: the chain proceeds', async () => {
    state.dirty = true;
    registerAsker(async () => true);
    const { registry, viewer } = setup();
    expect((await dispatchOpenInEditor('doc_a', viewer, registry)).ok).toBe(true);
    expect(state.calls).toContain('open doc_a editor');
  });

  it('dirty scene without a dialog to ask (MCP): refused, never silently discarded', async () => {
    state.dirty = true;
    const { registry, viewer } = setup();
    const r = await registry.execute(OPEN_IN_EDITOR_COMMAND, { documentId: 'doc_a' }, { origin: 'mcp', viewer });
    expect(r).toMatchObject({ ok: false, kind: 'threw', reason: UNSAVED_SCENE });
    expect(state.calls).toEqual([]);
  });

  it('MCP refuses a dirty scene before the dashboard was ever opened, and the next open works', async () => {
    state.dirty = true;
    const ask = vi.fn(() => new Promise<boolean>(() => {}));
    registerAsker(ask, () => false);
    const { registry, viewer } = setup();
    expect(await registry.execute(OPEN_IN_EDITOR_COMMAND, { documentId: 'doc_a' }, { origin: 'mcp', viewer }))
      .toMatchObject({ ok: false, reason: UNSAVED_SCENE });
    expect(ask).not.toHaveBeenCalled();
    expect(state.calls).toEqual([]);
    expect(state.lockHeld).toBe(false);
    state.dirty = false;
    expect((await dispatchOpenInEditor('doc_b', viewer, registry)).ok).toBe(true);
  });

  it('cleanup cancels its running dirty question and releases the open lock', async () => {
    state.dirty = true;
    let answer!: (value: boolean) => void;
    const ask = vi.fn(() => new Promise<boolean>(resolve => { answer = resolve; }));
    const unregister = registerAsker(ask);
    const { registry, viewer } = setup();
    const pending = dispatchOpenInEditor('doc_a', viewer, registry);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
    expect(state.lockHeld).toBe(true);
    unregister();
    expect(await pending).toMatchObject({ ok: true, value: { status: 'dirty-cancelled' } });
    expect(state.calls).toEqual([]);
    expect(state.lockHeld).toBe(false);
    answer(true); // A late answer from the old dialog cannot resume the cancelled open.
    state.dirty = false;
    expect((await dispatchOpenInEditor('doc_b', viewer, registry)).ok).toBe(true);
    expect(state.calls.filter(c => c.startsWith('open '))).toEqual(['open doc_b editor']);
  });

  it('old cleanup cancels only its question and preserves an overlapping registration', async () => {
    const oldCleanup = registerAsker(() => new Promise<boolean>(() => {}));
    const oldQuestion = getOpenInEditorDirtyAsker()!.ask();
    const ask = vi.fn(async () => true);
    const newCleanup = registerAsker(ask);
    oldCleanup();
    expect(await oldQuestion).toBe(false);
    expect(await getOpenInEditorDirtyAsker()!.ask()).toBe(true);
    expect(ask).toHaveBeenCalledOnce();
    oldCleanup();
    expect(getOpenInEditorDirtyAsker()).not.toBeNull();
    newCleanup();
    expect(getOpenInEditorDirtyAsker()).toBeNull();
  });

  it('reports the chain refusal when the target disappears after command enablement', async () => {
    registerAsker(async () => { state.hasEditor = false; return true; });
    const { registry, viewer } = setup();
    expect(await dispatchOpenInEditor('doc_a', viewer, registry)).toMatchObject({
      ok: false, reason: ERR_EDITOR_UNAVAILABLE, details: { status: 'bad-target' },
    });
    expect(state.calls).toEqual([]);
    expect(state.lockHeld).toBe(false);
  });

  it('two concurrent opens: the second is accepted and wins, the first ends superseded', async () => {
    function holdOpen(id: string) {
      let release!: () => void;
      state.holds.set(id, new Promise<void>(resolve => { release = resolve; }));
      return release;
    }
    const releaseA = holdOpen('doc_a');
    const releaseB = holdOpen('doc_b');
    const { registry, viewer } = setup();
    const open = (documentId: string) =>
      registry.execute(OPEN_IN_EDITOR_COMMAND, { documentId }, { origin: 'mcp', viewer });
    const first = open('doc_a');
    try {
      await vi.waitFor(() => expect(state.calls).toContain('open doc_a editor'));
      const second = open('doc_b');
      await vi.waitFor(() => expect(state.calls).toContain('open doc_b editor'));
      releaseB();
      expect(await second).toEqual({ ok: true, value: { status: 'opened', documentId: 'doc_b' } });
      expect(state.activeDocumentId).toBe('doc_b');
      expect(state.active).toBe('editor');
    } finally {
      releaseB();
      releaseA();
    }
    expect(await first).toEqual({ ok: true, value: { status: 'superseded', documentId: 'doc_a' } });
    expect(state.activeDocumentId).toBe('doc_b');
    expect(state.active).toBe('editor');
    expect(state.editorEntries).toEqual(['doc_b']);
  });

  it('is navigation: no undo label, not a macro command', () => {
    const { registry } = setup();
    const d = registry.get(OPEN_IN_EDITOR_COMMAND)!;
    expect(d.undoLabel).toBeUndefined();
    expect(d.macro).toBeUndefined();
  });
});
