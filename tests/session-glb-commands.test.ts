// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 P1b B — the file verbs of a session-only page: `session.loadGlb`, `session.saveGlb`, `session.reset`.
 *
 * Pinned here:
 *  1. Descriptors are open in the core, the bodies load lazily (loader spy) and need nothing private.
 *  2. saveGlb: the authored export of the active document (never an exporter of its own), references stay
 *     references, nothing reaches the write layer, a test run refuses, MCP gets name and size and no download.
 *  3. loadGlb: both GLB variants, a refused file, a cancelled question, an error after the confirmation
 *     (old state, history and profile stay, finding N1 with one stable id, cleared when the source changes).
 *  4. reset: no recovery path of its own, under the one load order (double click, late click), MCP only
 *     with `confirm: true`.
 *  5. Profile and the unload question survive every outcome.
 *  6. The drop rule and the MCP door.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { assertOwns } from '../src/core/engine/rv-document-open';
import { ensureSessionCommandsRegistered, SESSION_COMMAND_IDS } from '../src/core/hmi/session-command-descriptors';
import { registerSessionDocumentHost, SESSION_LOAD_PROBLEM_ID } from '../src/core/hmi/session-file';
import { dropIsSessionDocument } from '../src/plugins/unified-import/session-drop-rule';
import { getProblem, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { getProjectStore } from '../src/core/project/project-store';
import { getInstructions, hideInstruction } from '../src/core/hmi/instruction-store';
import {
  _resetSessionPolicyForTest, attachSessionDirtyProbe, getSessionOrigin, markSessionClean, noteSessionOrigin,
  sessionHasUnsavedWork, setManifestSessionOnly,
} from '../src/core/rv-session-policy';
import { _resetAppProfileForTest, appProfileSessionOnly, applyAppProfile, lockedMode } from '../src/core/rv-app-profile';
import type { RVViewer } from '../src/core/rv-viewer';

// ─── Doubles ─────────────────────────────────────────────────────────────────────────────

const h = vi.hoisted(() => ({
  loaderSpy: vi.fn(),
  ask: vi.fn(async (_question: unknown) => true),
  store: {
    openTransient: vi.fn(async (..._args: unknown[]) => undefined),
    openDocument: vi.fn(async (..._args: unknown[]) => undefined),
    exportSceneGlb: vi.fn(async (_opts: unknown) => new Uint8Array([1, 2, 3, 4])),
    documentIdentity: vi.fn(() => ({ id: 'doc' })),
  },
  active: { ctx: null as null | { viewer: unknown; doc: { isDisposed: boolean; lockOwner: { kind: string } | null } } },
  downloadAssetGlb: vi.fn(),
}));

vi.mock('../src/core/hmi/session-command-impl', async (importOriginal) => {
  h.loaderSpy();
  return importOriginal();
});
// Every double keeps the module's other exports: the browser links named imports strictly.
vi.mock('../src/core/hmi/delete-confirm-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/delete-confirm-store')>(), askConfirm: (q: unknown) => h.ask(q),
}));
vi.mock('../src/core/hmi/usage-gate', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/usage-gate')>(),
  needsTermsForAction: () => false, requireTermsForAction: async () => true,
}));
vi.mock('../src/core/share/rv-share-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/share/rv-share-store')>(), requireSharedModelExportAllowed: () => undefined,
}));
vi.mock('../src/core/editor/active-asset-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/editor/active-asset-store')>(), getActiveAssetContext: () => h.active.ctx,
}));
vi.mock('../src/core/editor/active-document-view', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/editor/active-document-view')>(), resolveActiveDocumentView: () => ({ name: 'My Cell' }),
}));
vi.mock('../src/core/editor/rv-asset-library-save', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/editor/rv-asset-library-save')>(),
  downloadAssetGlb: (...args: unknown[]) => h.downloadAssetGlb(...args),
}));

/** Everything the page could keep: nothing a session verb does may change it (plan-2771, documents-projects 7). */
const storageSnapshot = (): string => JSON.stringify(Object.entries(localStorage).sort());
let storageBefore = '';

const VIEWER = { documentOpenId: 1, currentModelRoot: null, modes: { activeMode: 'hmi' } } as unknown as RVViewer;

// ─── Fixtures ────────────────────────────────────────────────────────────────────────────

function glbBytes(json: object): Uint8Array {
  const text = JSON.stringify(json);
  const jsonBytes = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4, ' '));
  const out = new Uint8Array(20 + jsonBytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, out.length, true);
  view.setUint32(12, jsonBytes.length, true); view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  return out;
}
const file = (name: string, bytes: Uint8Array | string): File =>
  Object.assign(new Blob([bytes as BlobPart]), { name, lastModified: 0, webkitRelativePath: '' });
const realvirtualGlb = (name = 'cell.glb') => file(name, glbBytes({
  asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [], extras: { realvirtual: { idVersion: 1, NodeId: 'root' } } }],
}));
const plainGlb = (name = 'part.glb') => file(name, glbBytes({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [] }] }));

let registry: CommandRegistry;
/** File names handed to the browser: one entry per anchor click. */
let downloads: string[];
let edits: { edit: (id: string) => void; undo: () => void };

const run = (id: string, args: unknown, origin: 'ui' | 'mcp' = 'ui') => registry.execute(id, args, { origin, viewer: VIEWER });

beforeEach(() => {
  downloads = [];
  hideInstruction('session-load-add-cad');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) { downloads.push(this.download); });
  let n = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:session/${++n}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  _resetSessionPolicyForTest(); _resetAppProfileForTest(); resetProblemsForTests();
  setManifestSessionOnly({ app: { sessionOnly: true } });
  setSceneStore(h.store as never);
  noteSessionOrigin({ projectId: 'prj_start', documentId: 'doc_start', name: 'Start', backend: getProjectStore().getBackend() });
  storageBefore = storageSnapshot();
  const log: string[] = []; let clean: string[] = [];
  attachSessionDirtyProbe(() => log.join() !== clean.join(), () => { clean = [...log]; });
  edits = { edit: id => { log.push(id); }, undo: () => { log.pop(); } };
  for (const spy of [h.loaderSpy, h.ask, h.store.openTransient, h.store.openDocument, h.store.exportSceneGlb, h.store.documentIdentity, h.downloadAssetGlb]) spy.mockClear();
  h.ask.mockImplementation(async () => true);
  h.store.exportSceneGlb.mockImplementation(async () => new Uint8Array([1, 2, 3, 4]));
  h.store.documentIdentity.mockImplementation(() => ({ id: 'doc' }));
  h.store.openTransient.mockImplementation(async () => undefined);
  h.store.openDocument.mockImplementation(async (_id: unknown, opts: unknown) => {
    await Promise.resolve();
    assertOwns((opts as { openContext: Parameters<typeof assertOwns>[0] }).openContext);
  });
  h.active.ctx = null;
  h.downloadAssetGlb.mockImplementation(async (_viewer: unknown, _doc: unknown, _name: unknown, deliver?: (glb: Uint8Array) => void) => {
    deliver?.(new Uint8Array([9, 9, 9, 9, 9])); return true;
  });
  registry = new CommandRegistry();
  ensureSessionCommandsRegistered(registry);
});
afterEach(() => { vi.restoreAllMocks(); });

// ─── 1. Descriptors ──────────────────────────────────────────────────────────────────────

describe('descriptors are open, the bodies are lazy, nothing private is needed', () => {
  it('registers the three commands with their class, door and no undo or macro', () => {
    expect(SESSION_COMMAND_IDS).toEqual(['session.loadGlb', 'session.saveGlb', 'session.reset']);
    expect(registry.get('session.loadGlb')).toMatchObject({ readOnly: false, toolClass: 'destructive', macro: false, scope: 'none', available: true, argsSchema: { file: 'object' } });
    expect(registry.get('session.saveGlb')).toMatchObject({ readOnly: true, toolClass: 'read', macro: false, argsSchema: {} });
    expect(registry.get('session.reset')).toMatchObject({ readOnly: false, toolClass: 'destructive', macro: false, argsSchema: { confirm: 'boolean' } });
    for (const id of SESSION_COMMAND_IDS) expect(registry.get(id)?.undoLabel, id).toBeUndefined();
  });

  it('loads the implementation only when a command runs (loader spy)', async () => {
    expect(h.loaderSpy).not.toHaveBeenCalled();
    expect((await run('session.reset', { confirm: true }, 'mcp')).ok).toBe(true);
    expect(h.loaderSpy).toHaveBeenCalledTimes(1);
  });

  // The source scans (no private import, no static body import, no exporter of its own) are in
  // session-glb-commands.node.test.ts.
});

// ─── 2. saveGlb ──────────────────────────────────────────────────────────────────────────

describe('session.saveGlb', () => {
  it('takes the editor\'s own authored export, hands the file out and marks the state clean afterwards', async () => {
    h.active.ctx = { viewer: VIEWER, doc: { isDisposed: false, lockOwner: null } };
    edits.edit('a');
    expect(sessionHasUnsavedWork()).toBe(true);
    const result = await run('session.saveGlb', {});
    expect(result).toMatchObject({ ok: true, value: { fileName: 'My Cell.glb', bytes: 5, downloaded: true } });
    expect(h.downloadAssetGlb).toHaveBeenCalledTimes(1); // the existing exporter, not one of our own
    expect(downloads).toEqual(['My Cell.glb']);
    expect(sessionHasUnsavedWork()).toBe(false);
    edits.edit('b');
    expect(sessionHasUnsavedWork()).toBe(true);
  });

  it('exports the scene document with references kept as references and never reaches the write layer', async () => {
    const result = await run('session.saveGlb', {});
    expect(result.ok).toBe(true);
    expect(h.store.exportSceneGlb).toHaveBeenCalledWith({ embedReferences: false }); // the online library is never embedded
    expect(downloads).toEqual(['My Cell.glb']);
    expect(storageSnapshot()).toBe(storageBefore); // nothing was kept in the browser
  });

  it('refuses during a test run, with the reason, and exports nothing', async () => {
    h.active.ctx = { viewer: VIEWER, doc: { isDisposed: false, lockOwner: { kind: 'test-run' } } };
    const result = await run('session.saveGlb', {});
    expect(result).toMatchObject({ ok: false, kind: 'refused', reason: expect.stringContaining('test run') });
    expect(h.downloadAssetGlb).not.toHaveBeenCalled();
    expect(downloads).toEqual([]);
  });

  it('answers name and size over MCP, offers no download and leaves the unload question as it was', async () => {
    h.active.ctx = { viewer: VIEWER, doc: { isDisposed: false, lockOwner: null } };
    edits.edit('a');
    const result = await run('session.saveGlb', {}, 'mcp');
    expect(result).toMatchObject({ ok: true, value: { fileName: 'My Cell.glb', bytes: 5, downloaded: false } });
    expect(downloads).toEqual([]);
    expect(sessionHasUnsavedWork()).toBe(true);
  });

  it('keeps the warning when the download fails', async () => {
    h.active.ctx = { viewer: VIEWER, doc: { isDisposed: false, lockOwner: null } };
    edits.edit('a');
    h.downloadAssetGlb.mockRejectedValueOnce(new Error('disk full'));
    const result = await run('session.saveGlb', {});
    expect(result.ok).toBe(false);
    expect(sessionHasUnsavedWork()).toBe(true);
  });

  it('is no history step and no macro line', () => {
    const descriptor = registry.get('session.saveGlb');
    expect(descriptor?.macro).toBe(false);
    expect(descriptor?.undoLabel).toBeUndefined();
  });
});

// ─── 3. loadGlb ──────────────────────────────────────────────────────────────────────────

describe('session.loadGlb', () => {
  it('asks "Replace the current model?" and opens a realvirtual GLB as a transient session document', async () => {
    edits.edit('a');
    const result = await run('session.loadGlb', { file: realvirtualGlb() });
    expect(result).toMatchObject({ ok: true, value: { status: 'done', name: 'cell' } });
    expect(h.ask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Replace the current model?' }));
    expect(h.store.openTransient).toHaveBeenCalledTimes(1);
    const [scene, opts] = h.store.openTransient.mock.calls[0] as unknown as [{ base: { kind: string; url: string }; edits: { ops: unknown[] } }, { openContext: object }];
    expect(scene.base).toMatchObject({ kind: 'builtin', url: expect.stringMatching(/^blob:session\//) });
    expect(scene.edits.ops).toEqual([]); // no op log, no manifest row, no scriptRef, no live right from foreign bytes
    expect(opts.openContext).toBeTruthy();
    expect(h.store.openDocument).not.toHaveBeenCalled(); // a loaded file is never a project document
    expect(storageSnapshot()).toBe(storageBefore); // nothing was kept in the browser
    expect(sessionHasUnsavedWork()).toBe(false); // the loaded state is the clean point
  });

  it('refuses a GLB without the realvirtual stamp (D31): hint on the notice surface, nothing replaced, no finding, no question', async () => {
    edits.edit('a');
    const result = await run('session.loadGlb', { file: plainGlb('part.glb') });
    expect(result).toMatchObject({ ok: false, kind: 'refused', reason: expect.stringContaining('Use Add CAD to add this file as a part.') });
    expect(getInstructions().map(i => i.text)).toContain('Use Add CAD to add this file as a part.');
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.store.openTransient).not.toHaveBeenCalled();
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toBeUndefined();
    expect(sessionHasUnsavedWork()).toBe(true); // state and history as they were
  });

  it('hands both kinds to a registered document host (the transient editor entry), which then owns the open', async () => {
    const seen: string[] = [];
    const release = registerSessionDocumentHost({ openGlb: async ({ kind, name }) => { seen.push(`${kind}:${name}`); } });
    await run('session.loadGlb', { file: realvirtualGlb('cell.glb') });
    await run('session.loadGlb', { file: plainGlb('part.glb') });
    release();
    expect(seen).toEqual(['realvirtual:cell', 'plain:part']);
    expect(h.store.openTransient).not.toHaveBeenCalled();
    expect(await run('session.loadGlb', { file: plainGlb('again.glb') })).toMatchObject({ ok: false, kind: 'refused' }); // released: refused again
  });

  it('rejects what is not a GLB and what is damaged, before any question, and leaves the state alone', async () => {
    edits.edit('a');
    const notGlb = await run('session.loadGlb', { file: file('notes.txt', 'hello world') });
    expect(notGlb).toMatchObject({ ok: false, reason: expect.stringContaining('not a GLB') });
    const damaged = glbBytes({ asset: { version: '2.0' } });
    new DataView(damaged.buffer).setUint32(8, 7, true); // header length no longer matches the file
    const broken = await run('session.loadGlb', { file: file('broken.glb', damaged) });
    expect(broken).toMatchObject({ ok: false, reason: expect.stringContaining('damaged') });
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.store.openTransient).not.toHaveBeenCalled();
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toMatchObject({ severity: 'error' });
    expect(sessionHasUnsavedWork()).toBe(true);
  });

  it('changes nothing when the question is answered with no (X, Escape and the backdrop all answer no)', async () => {
    edits.edit('a');
    h.ask.mockImplementationOnce(async () => false);
    const result = await run('session.loadGlb', { file: realvirtualGlb() });
    expect(result).toMatchObject({ ok: true, value: { status: 'cancelled' } });
    expect(h.store.openTransient).not.toHaveBeenCalled();
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toBeUndefined();
    expect(sessionHasUnsavedWork()).toBe(true);
  });

  it('after a failure behind the confirmation: old state and profile stay, finding N1 has one stable id, the next source clears it', async () => {
    const release = applyAppProfile('planner', { sessionOnly: true, lockMode: 'editor', commands: { allow: ['session.*'], reason: 'not in this app' } } as never, { projectId: 'prj_start', documentId: 'doc_start' });
    edits.edit('a');
    h.store.openTransient.mockRejectedValueOnce(new Error('GLB parse error'));
    const first = await run('session.loadGlb', { file: realvirtualGlb('one.glb') });
    expect(first).toMatchObject({ ok: false, reason: 'GLB parse error' });
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toMatchObject({ id: 'session-load-failed', severity: 'error', title: expect.stringContaining('one') });
    expect(sessionHasUnsavedWork()).toBe(true); // history and clean point untouched
    expect(appProfileSessionOnly()).toBe(true);
    expect(lockedMode()).toBe('editor');
    h.store.openTransient.mockRejectedValueOnce(new Error('again'));
    await run('session.loadGlb', { file: realvirtualGlb('two.glb') });
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)?.title).toContain('two'); // replaced, not stacked
    await run('session.loadGlb', { file: realvirtualGlb('three.glb') }); // the source changes
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toBeUndefined();
    expect(appProfileSessionOnly()).toBe(true);
    release();
  });

  it('is refused over MCP and in a batch: a file is not a JSON argument', async () => {
    for (const args of [{ file: 'cell.glb' }, { file: { name: 'cell.glb' } }, {}]) {
      expect(await run('session.loadGlb', args, 'mcp'), JSON.stringify(args)).toMatchObject({ ok: false, kind: 'invalid-args', reason: expect.stringContaining('cannot be handed over through MCP') });
    }
    // Even a real Blob never loads without a person in front of the screen.
    expect(await run('session.loadGlb', { file: realvirtualGlb() }, 'mcp')).toMatchObject({ ok: false, kind: 'refused' });
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.store.openTransient).not.toHaveBeenCalled();
  });

  it('the last click wins: an older load is a silent no-op when a newer click came in', async () => {
    const answers: Array<(ok: boolean) => void> = [];
    h.ask.mockImplementation(() => new Promise<boolean>(resolve => { answers.push(resolve); }));
    const older = run('session.loadGlb', { file: realvirtualGlb('older.glb') });
    const newer = run('session.loadGlb', { file: realvirtualGlb('newer.glb') });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0](true); answers[1](true);
    expect(await older).toMatchObject({ ok: true, value: { status: 'superseded' } });
    expect(await newer).toMatchObject({ ok: true, value: { status: 'done', name: 'newer' } });
    expect(h.store.openTransient).toHaveBeenCalledTimes(1);
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toBeUndefined();
  });
});

// ─── 4. reset ────────────────────────────────────────────────────────────────────────────

describe('session.reset', () => {
  it('asks in the UI, then loads the start document again through the normal opener (no recovery path of its own)', async () => {
    edits.edit('a');
    const result = await run('session.reset', {});
    expect(result).toMatchObject({ ok: true, value: { status: 'done', name: 'Start' } });
    expect(h.ask).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Reset' }));
    expect(h.store.openDocument).toHaveBeenCalledTimes(1);
    expect(h.store.openDocument).toHaveBeenCalledWith('doc_start', expect.objectContaining({ name: 'Start', intent: 'explicit', updateUrl: false }));
    expect(sessionHasUnsavedWork()).toBe(false); // no warning after a reset
    expect(storageSnapshot()).toBe(storageBefore); // nothing was kept in the browser
  });

  it('plan-2852 P1b C: a host that owns the surface takes the start document back itself — the opener is not used', async () => {
    edits.edit('a');
    const seen: string[] = [];
    const release = registerSessionDocumentHost({
      openGlb: async () => undefined,
      resetToOrigin: async ({ origin }) => { seen.push(origin.documentId); return true; },
    });
    const result = await run('session.reset', {});
    release();
    expect(result).toMatchObject({ ok: true, value: { status: 'done', name: 'Start' } });
    expect(seen).toEqual(['doc_start']);
    expect(h.store.openDocument).not.toHaveBeenCalled();
    expect(sessionHasUnsavedWork()).toBe(false);
  });

  it('plan-2852 P1b C: a host that is not the surface on screen leaves the reset to the normal opener', async () => {
    const release = registerSessionDocumentHost({ openGlb: async () => undefined, resetToOrigin: async () => false });
    await run('session.reset', {});
    release();
    expect(h.store.openDocument).toHaveBeenCalledTimes(1);
  });

  it('plan-2852 P1b C: a host that fails on reset gives finding N1 and keeps the unload question', async () => {
    edits.edit('a');
    const release = registerSessionDocumentHost({
      openGlb: async () => undefined,
      resetToOrigin: async () => { throw new Error('the editor refused'); },
    });
    const result = await run('session.reset', {});
    release();
    expect(result).toMatchObject({ ok: false });
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toMatchObject({ code: 'session-load-failed' });
    expect(sessionHasUnsavedWork()).toBe(true);
  });

  it('changes nothing when the question is answered with no', async () => {
    edits.edit('a');
    h.ask.mockImplementationOnce(async () => false);
    expect(await run('session.reset', {})).toMatchObject({ ok: true, value: { status: 'cancelled' } });
    expect(h.store.openDocument).not.toHaveBeenCalled();
    expect(sessionHasUnsavedWork()).toBe(true);
  });

  it('runs over MCP only with confirm: true, and then without a question', async () => {
    expect(await run('session.reset', {}, 'mcp')).toMatchObject({ ok: false, kind: 'refused', reason: expect.stringContaining('confirm: true') });
    expect(await run('session.reset', { confirm: false }, 'mcp')).toMatchObject({ ok: false, kind: 'refused' });
    expect(h.store.openDocument).not.toHaveBeenCalled();
    expect(await run('session.reset', { confirm: true }, 'mcp')).toMatchObject({ ok: true, value: { status: 'done' } });
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.store.openDocument).toHaveBeenCalledTimes(1);
  });

  it('is unavailable without a start document (a page that is not session-only)', async () => {
    _resetSessionPolicyForTest();
    expect(getSessionOrigin()).toBeNull();
    expect(await run('session.reset', { confirm: true }, 'mcp')).toMatchObject({ ok: false, kind: 'unavailable' });
  });

  it('refuses to switch silently when another backend is current than the one captured at entry', async () => {
    _resetSessionPolicyForTest();
    setManifestSessionOnly({ app: { sessionOnly: true } });
    noteSessionOrigin({ projectId: 'prj_start', documentId: 'doc_start', name: 'Start', backend: { kind: 'other' } });
    const result = await run('session.reset', { confirm: true }, 'mcp');
    expect(result).toMatchObject({ ok: false });
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toBeDefined();
    expect(h.store.openDocument).not.toHaveBeenCalled();
  });

  it('double click: only the last click loads, the first one is superseded and reports nothing', async () => {
    const answers: Array<(ok: boolean) => void> = [];
    h.ask.mockImplementation(() => new Promise<boolean>(resolve => { answers.push(resolve); }));
    const first = run('session.reset', {});
    const second = run('session.reset', {});
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0](true); answers[1](true);
    expect(await first).toMatchObject({ ok: true, value: { status: 'superseded' } });
    expect(await second).toMatchObject({ ok: true, value: { status: 'done' } });
    expect(h.store.openDocument).toHaveBeenCalledTimes(1);
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toBeUndefined();
  });

  it('a late click while the load runs takes over; the running one ends superseded, not failed', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.store.openDocument.mockImplementationOnce(async (_id: unknown, opts: unknown) => {
      await gate;
      assertOwns((opts as { openContext: Parameters<typeof assertOwns>[0] }).openContext);
    });
    const running = run('session.reset', { confirm: true }, 'mcp');
    await vi.waitFor(() => expect(h.store.openDocument).toHaveBeenCalledTimes(1));
    const late = run('session.reset', { confirm: true }, 'mcp');
    release();
    expect(await running).toMatchObject({ ok: true, value: { status: 'superseded' } });
    expect(await late).toMatchObject({ ok: true, value: { status: 'done' } });
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toBeUndefined();
  });

  it('load and reset share the one order: a reset after a load click wins', async () => {
    const answers: Array<(ok: boolean) => void> = [];
    h.ask.mockImplementation(() => new Promise<boolean>(resolve => { answers.push(resolve); }));
    const load = run('session.loadGlb', { file: realvirtualGlb() });
    const reset = run('session.reset', {});
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0](true); answers[1](true);
    expect(await load).toMatchObject({ ok: true, value: { status: 'superseded' } });
    expect(await reset).toMatchObject({ ok: true, value: { status: 'done' } });
    expect(h.store.openTransient).not.toHaveBeenCalled();
    expect(h.store.openDocument).toHaveBeenCalledTimes(1);
  });

  it('a failed reset is a finding with the same stable id and keeps the profile', async () => {
    const release = applyAppProfile('planner', { sessionOnly: true, commands: { allow: ['session.*'], reason: 'not in this app' } } as never, { projectId: 'prj_start', documentId: 'doc_start' });
    h.store.openDocument.mockRejectedValueOnce(new Error('source gone'));
    expect(await run('session.reset', { confirm: true }, 'mcp')).toMatchObject({ ok: false, reason: 'source gone' });
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toMatchObject({ detail: expect.stringContaining('source gone') });
    expect(appProfileSessionOnly()).toBe(true);
    await run('session.reset', { confirm: true }, 'mcp');
    expect(getProblem(SESSION_LOAD_PROBLEM_ID)).toBeUndefined();
    release();
  });
});

// ─── 5. profile, unload ──────────────────────────────────────────────────────────────────

describe('profile and the unload question over load, error, reset and test run', () => {
  it('never touches the profile layer (source) and keeps it through every outcome (runtime)', async () => {
    const release = applyAppProfile('planner', { sessionOnly: true, lockMode: 'editor', commands: { allow: ['session.*'], reason: 'not in this app' } } as never, { projectId: 'prj_start', documentId: 'doc_start' });
    await run('session.loadGlb', { file: realvirtualGlb() });
    h.store.openTransient.mockRejectedValueOnce(new Error('boom'));
    await run('session.loadGlb', { file: realvirtualGlb('boom.glb') });
    await run('session.reset', { confirm: true }, 'mcp');
    h.active.ctx = { viewer: VIEWER, doc: { isDisposed: false, lockOwner: { kind: 'test-run' } } };
    await run('session.saveGlb', {});
    expect(appProfileSessionOnly()).toBe(true);
    expect(lockedMode()).toBe('editor');
    release();
  });

  it('beforeunload: clean after the download and after a reset, dirty stays when the download failed', async () => {
    h.active.ctx = { viewer: VIEWER, doc: { isDisposed: false, lockOwner: null } };
    edits.edit('a');
    h.downloadAssetGlb.mockRejectedValueOnce(new Error('blocked'));
    await run('session.saveGlb', {});
    expect(sessionHasUnsavedWork()).toBe(true);
    await run('session.saveGlb', {});
    expect(sessionHasUnsavedWork()).toBe(false);
    edits.edit('b');
    expect(sessionHasUnsavedWork()).toBe(true);
    await run('session.reset', { confirm: true }, 'mcp');
    expect(sessionHasUnsavedWork()).toBe(false);
    markSessionClean();
  });
});

// ─── 6. drop rule ────────────────────────────────────────────────────────────────────────

describe('drop rule', () => {
  it('sends one realvirtual GLB to session.loadGlb and leaves a plain GLB (and everything else) to Add CAD', async () => {
    expect(await dropIsSessionDocument([realvirtualGlb()])).toBe(true);
    expect(await dropIsSessionDocument([plainGlb()])).toBe(false);
    expect(await dropIsSessionDocument([realvirtualGlb('a.glb'), realvirtualGlb('b.glb')])).toBe(false);
    expect(await dropIsSessionDocument([file('model.step', 'ISO-10303')])).toBe(false);
    expect(await dropIsSessionDocument([file('fake.glb', 'not a glb at all')])).toBe(false);
  });

  it('is off on a page that is not session-only', async () => {
    _resetSessionPolicyForTest();
    expect(await dropIsSessionDocument([realvirtualGlb()])).toBe(false);
  });
});
