// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeEditFixture } from './helpers/native-edit-fixture';
import { nativeByteGlb } from './helpers/native-byte-glb';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { nativeGrants, answerConsent, NATIVE_GRANTS_STORAGE_KEY } from '../src/core/project/rv-native-grants';
import { NATIVE_GRANT_LABELS_KEY } from '../src/core/project/rv-native-grant-labels';
import { McpCommandTools, runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { buildCallContext, dispatchBoundCommand } from '../src/core/hmi/rv-command-context';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { macroBookOf, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { replayMacro } from '../src/plugins/mcp-bridge/rv-mcp-macro-replay';
import { isLoadedNativeMacro } from '../src/core/engine/rv-native-loaded-macro';
import { finishDocumentSave } from '../src/core/editor/rv-finish-document-save';
import { intakeNativeGlb } from '../src/core/engine/rv-native-byte-intake';
import { intakeNativeEdit } from '../src/core/engine/rv-native-edit-intake';
import { saveDocument, noteLoadedRevision } from '../src/core/editor/rv-save-document';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { completeNewEmptyOpening } from '../src/core/project/rv-native-document-actions';
import { createTestViewer } from './helpers/create-test-viewer';
import { buildEmptyGlbBlob } from '../src/core/hmi/scene/empty-glb';
import { LibraryProjectLoader, setLibraryProjectLoader } from '../src/core/library/library-project-loader';
import { installLibraryProjectsProvider, uninstallLibraryProjectsProvider } from '../src/core/library/library-projects-provider';
import { resetLibrarySourceRegistryForTests } from '../src/core/library/library-source-registry';
import { copyLibraryDocumentIntoProject } from '../src/core/library/library-copy-into-project';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import type { RvProject } from '../src/core/project/rv-project-types';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// Draft/history and the save/create paths are exercised through real entry points.
await Promise.all([
  import('../src/core/ops/rv-document-drafts'),
  import('../src/core/ops/rv-document-history-recompose'),
  import('../src/core/thumbnails/rv-thumbnail-write'),
  import('../src/core/project/rv-document-ops'),
  import('../src/core/hmi/scene/rv-scene-glb-io'),
  import('../src/core/hmi/scene/scene-store-singleton'),
  import('../src/core/editor/rv-parametric-share'),
  import('../src/core/project/rv-manifest-row-merge'),
]);

let world: Awaited<ReturnType<typeof nativeEditFixture>> | undefined;
let serial = 0;
const code = () => `function generate() { /* edit-${++serial} */ }`;
beforeEach(() => { localStorage.removeItem(NATIVE_GRANTS_STORAGE_KEY); localStorage.removeItem(NATIVE_GRANT_LABELS_KEY); });
afterEach(() => {
  world?.dispose(); world = undefined; vi.restoreAllMocks();
  localStorage.removeItem(NATIVE_GRANTS_STORAGE_KEY); localStorage.removeItem(NATIVE_GRANT_LABELS_KEY);
});
const save = (openId: number) => finishDocumentSave({ viewer: null, store: null, backend: null,
  documentId: 'native-test', relPath: 'native-test.glb', nativeOpeningId: openId });

describe('native direct edit intake', () => {
  it('a clean existing Sandbox document saves its direct code and reloads it without a question', async () => {
    const w = world = await nativeEditFixture(nativeByteGlb(code(), { runtime: 'Sandbox' }));
    const text = code(), base = w.doc.base;
    if (base.kind !== 'document') throw new Error('Expected document base');
    expect(nativeGrants.inspectOpening(w.openId).status).toBe('session');
    const project = installFakeDocumentProject({ documents: [{ id: base.documentId, path: base.path, name: base.name }],
      files: { [base.path]: new Uint8Array(nativeByteGlb('stored sandbox', { runtime: 'Sandbox' })) } });
    try {
      await w.doc.setFieldAwaited(w.path, 'ParametricComponent', 'Runtime', 'Three', 'Sandbox');
      await w.write(text); expect(w.codes).toEqual([text]);
      expect(nativeGrants.listGrants()).toEqual([]);
      await noteLoadedRevision(project.backend, base.path);
      expect(await saveDocument(w.viewer, w.doc)).toMatchObject({ kind: 'saved' });
      expect(nativeGrants.listGrants()).toContain(await nativeConsentKey('Three', text));
      const bytes = project.files.get(base.path)!;
      w.dispose(); world = await nativeEditFixture(new Uint8Array(bytes).buffer);
      await world.build(); expect(world.codes).toEqual([text]);
      expect(nativeGrants.inspectOpening(world.openId)).toMatchObject({ unanswered: [], requests: [] });
    } finally { project.restore(); }
  });

  it('an edit arriving during deferred initial byte intake cannot treat unknown bytes as clean', async () => {
    const w = world = await nativeEditFixture(), original = GLTFLoader.prototype.parseAsync;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const parsing = new Promise<void>(resolve => { entered = resolve; });
    const parser = vi.spyOn(GLTFLoader.prototype, 'parseAsync').mockImplementation(async function (this: GLTFLoader, data, path) {
      entered(); await gate;
      return original.call(this, data, path);
    });
    const loaded = code(), edited = code();
    const loading = w.viewer.loadModel('deferred-unknown.glb', { data: nativeByteGlb(loaded),
      preserveHierarchy: true, preserveAuthoringHierarchy: true });
    let unregister = () => {};
    try {
      await parsing;
      const openId = w.viewer.documentOpenId;
      // This is the same admission called before Draft/Accept or field writes.
      // Capture the refusal immediately so a broken early return cannot leave
      // an unhandled rejection while the actual byte parser is still deferred.
      let enteredEdit!: () => void, admitted = 0;
      const started = new Promise<void>(resolve => { enteredEdit = resolve; });
      const impl = { enabled: () => true as const, run: async () => {
        enteredEdit();
        await intakeNativeEdit(openId, { Runtime: 'Three', Code: edited }, {}, () => w.viewer.documentOpenId === openId);
        admitted++; return {};
      } };
      unregister = commandRegistry.register({ id: 'native.test.loading', label: 'Native edit during loading', scope: 'none',
        available: true, unavailableReason: 'Unavailable', readOnly: false, macro: false, argsSchema: {},
        eagerImpl: impl, impl: async () => impl });
      let settled = false;
      const result = commandRegistry.execute('native.test.loading', {}, { viewer: w.viewer, origin: 'mcp' })
        .then(response => { settled = true; return response; });
      await started;
      expect(settled).toBe(false);
      release(); await loading; await w.viewer.whenSceneReady();
      // After byte intake completes, unknown loaded code requires consent.
      expect(await result).toMatchObject({ ok: false, kind: 'consent-required' });
      expect(admitted).toBe(0);
      expect(nativeGrants.inspectOpening(openId)).toMatchObject({ status: 'none', unanswered: [await nativeConsentKey('Three', loaded)] });
      expect(nativeGrants.isGranted(openId, await nativeConsentKey('Three', edited))).toBe(false);
      expect(w.codes).toEqual([]); expect(nativeGrants.listGrants()).toEqual([]);
    } finally { release(); await loading; unregister(); parser.mockRestore(); }
  });

  it.each(['ui', 'execute', 'batch', 'bound', 'recorded'] as const)('a truly new empty model admits %s and subsequent code versions', async route => {
    const w = world = await nativeEditFixture(), text = code();
    expect(nativeGrants.inspectOpening(w.openId).status).toBe('always');
    const before = w.doc.document.opCount;
    const tools = new McpCommandTools(() => w.viewer);
    if (route === 'ui') {
      await w.doc.setField(w.path, 'ParametricComponent', 'Code', text, 'initial direct code'); await w.build();
    } else if (route === 'execute') expect(JSON.parse(await tools.webExecute(w.command, JSON.stringify({ code: text })))).toMatchObject({ ok: true });
    else if (route === 'batch') expect(JSON.parse(await tools.webBatch(JSON.stringify([{ command: w.command, args: { code: text } }])))).toMatchObject({ ok: true });
    else if (route === 'bound') expect(await dispatchBoundCommand(buildCallContext(w.command, { code: text }, w.viewer), w.viewer)).toMatchObject({ ok: true });
    else {
      const book = macroBookOf(w.doc.document, () => w.viewer.currentModelRoot!.userData.realvirtual);
      macroRecorder.start(w.doc.document, book, 'recorded', { name: 'Native edit' });
      expect((await runCommandStep({ command: w.command, args: { code: text }, viewer: w.viewer })).result.ok).toBe(true);
      const stopped = macroRecorder.stop()!;
      expect(stopped.macro.steps[0]).toMatchObject({ command: w.command, args: { code: text } });
      expect(isLoadedNativeMacro(stopped.macro)).toBe(false);
      const other = code(); await w.write(other); w.codes.length = 0;
      expect(await replayMacro(w.viewer, 'recorded', { signal: new AbortController().signal })).toMatchObject({ ok: true });
    }
    expect(w.codes).toEqual([text]);
    if (route !== 'recorded') expect(w.doc.document.opCount).toBe(before + 1);
    const next = code(); await w.write(next); expect(w.codes.at(-1)).toBe(next);
    expect(nativeGrants.listGrants()).toEqual([]);
    await save(w.openId);
    expect(nativeGrants.listGrants()).toContain(await nativeConsentKey('Three', next));
    // These are real file bytes in a fresh opening, not a fabricated origin.
    w.dispose(); world = await nativeEditFixture(nativeByteGlb(next));
    expect(nativeGrants.inspectOpening(world.openId).status).toBe('always');
    await world.build(); expect(world.codes).toEqual([next]);
  });

  it('session save remains temporary, and always save excludes unanswered imports', async () => {
    const initial = code(), imported = code(), w = world = await nativeEditFixture(nativeByteGlb(initial));
    answerConsent(w.openId, 'session', [await nativeConsentKey('Three', initial)]);
    const next = code(); await w.write(next); await save(w.openId);
    expect(nativeGrants.listGrants()).toEqual([]);
    await intakeNativeGlb(w.openId, nativeByteGlb(imported));
    nativeGrants.consentRequired(w.openId, [await nativeConsentKey('Three', initial)]);
    answerConsent(w.openId, 'always', [await nativeConsentKey('Three', initial)]);
    await save(w.openId);
    expect(nativeGrants.listGrants()).toContain(await nativeConsentKey('Three', next));
    expect(nativeGrants.listGrants()).not.toContain(await nativeConsentKey('Three', imported));
    w.dispose(); world = await nativeEditFixture(nativeByteGlb(imported));
    expect(nativeGrants.inspectOpening(world.openId).status).toBe('none');
    await expect(world.build()).rejects.toMatchObject({ code: 'consent-required' }); expect(world.codes).toEqual([]);
  });

  it.each(['session', 'always'] as const)('%s main approval is not replaced by the opposite imported-code answer on save', async first => {
    const initial = code(), imported = code(), w = world = await nativeEditFixture(nativeByteGlb(initial));
    const mainKey = await nativeConsentKey('Three', initial), importedKey = await nativeConsentKey('Three', imported);
    answerConsent(w.openId, first, [mainKey]);
    const edited = code(); await w.write(edited);
    await intakeNativeGlb(w.openId, nativeByteGlb(imported));
    answerConsent(w.openId, first === 'session' ? 'always' : 'session', [importedKey]);
    const later = code(); await w.write(later); await save(w.openId);
    expect(nativeGrants.inspectOpening(w.openId).status).toBe(first);
    expect(nativeGrants.listGrants().sort()).toEqual((first === 'session' ? [importedKey]
      : [mainKey, await nativeConsentKey('Three', edited), await nativeConsentKey('Three', later)]).sort());
  });

  it('a session import in a new empty model remains temporary while its edits stay durable', async () => {
    const w = world = await nativeEditFixture(), imported = code(), edited = code();
    await intakeNativeGlb(w.openId, nativeByteGlb(imported));
    answerConsent(w.openId, 'session', [await nativeConsentKey('Three', imported)]);
    await w.write(edited); await save(w.openId);
    expect(nativeGrants.inspectOpening(w.openId).status).toBe('always');
    expect(nativeGrants.listGrants()).toContain(await nativeConsentKey('Three', edited));
    expect(nativeGrants.listGrants()).not.toContain(await nativeConsentKey('Three', imported));
  });

  it('loaded macro writers and undo/redo/clone never reach edit admission', async () => {
    const initial = code(), w = world = await nativeEditFixture(nativeByteGlb(initial));
    answerConsent(w.openId, 'session', [await nativeConsentKey('Three', initial)]);
    const spy = vi.spyOn(nativeGrants, 'admitFromEdit'), loaded = code();
    await expect(w.write(loaded, 'loaded-macro')).rejects.toMatchObject({ code: 'consent-required' });
    expect(spy).not.toHaveBeenCalled();
    answerConsent(w.openId, 'session', [await nativeConsentKey('Three', loaded)]);
    await w.write(loaded, 'loaded-macro');
    await w.doc.undo(); await w.doc.redo();
    await w.doc.cloneNode(w.path); await w.doc.whenIdle();
    expect(spy).not.toHaveBeenCalled();
  });

  it('byte-seeded definitions stay byte intake, including explicit codePath context', async () => {
    const initial = code(), w = world = await nativeEditFixture(), imported = code();
    const spy = vi.spyOn(nativeGrants, 'admitFromEdit');
    await intakeNativeGlb(w.openId, nativeByteGlb(initial));
    await expect(intakeNativeEdit(w.openId, { Runtime: 'Three', Code: imported }, { nativeCodeSource: 'bytes' }))
      .rejects.toMatchObject({ code: 'consent-required' });
    expect(spy).not.toHaveBeenCalled();
    expect(nativeGrants.inspectOpening(w.openId).definitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: initial }), expect.objectContaining({ code: imported }),
    ]));
  });

  it.each(['history', 'autosave'] as const)('%s field replay never reaches edit admission', async source => {
    const old = code(), next = code(), w = world = await nativeEditFixture(nativeByteGlb(old));
    const spy = vi.spyOn(nativeGrants, 'admitFromEdit');
    let ops = [{ ...assetOpHeader(), kind: 'setField' as const, nodePath: w.path,
      componentType: 'ParametricComponent', fieldName: 'Code', value: next, prev: old }];
    if (source === 'autosave') {
      const { rootFrame, saveDocumentDraft, loadDocumentDraft, clearDocumentDraft } = await import('../src/core/ops/rv-document-drafts');
      const frame = rootFrame(null, `native-edit-autosave-${serial}`);
      await saveDocumentDraft({ frame, shell: { id: `native-edit-${serial}`, name: 'Native replay', base: w.doc.base, createdAt: Date.now() }, ops });
      const draft = await loadDocumentDraft(frame); expect(draft).not.toBeNull();
      ops = draft!.ops as typeof ops; await clearDocumentDraft(frame);
    }
    await w.doc.document.replayOps(JSON.parse(JSON.stringify(ops)));
    expect(spy).not.toHaveBeenCalled(); expect(w.codes).toEqual([]);
    await expect(w.build()).rejects.toMatchObject({ code: 'consent-required', keys: [await nativeConsentKey('Three', next)] });
  });

  it('rollback restores an admitted definition without another edit admission', async () => {
    const w = world = await nativeEditFixture(), floor = w.doc.document.opCount;
    await w.write(code());
    const spy = vi.spyOn(nativeGrants, 'admitFromEdit');
    await w.doc.document.rollbackTo(floor);
    expect(spy).not.toHaveBeenCalled(); expect(w.family.userData.realvirtual.ParametricComponent.Code).toBe('initial direct code');
  });

  it('save completion preserves the opening, its permissions and unanswered questions', async () => {
    const w = world = await nativeEditFixture(), imported = code();
    await intakeNativeGlb(w.openId, nativeByteGlb(imported));
    await expect(intakeNativeEdit(w.openId, { Runtime: 'Three', Code: imported })).rejects.toMatchObject({ code: 'consent-required' });
    const before = nativeGrants.inspectOpening(w.openId);
    await save(w.openId);
    expect(w.viewer.documentOpenId).toBe(w.openId);
    expect(nativeGrants.inspectOpening(w.openId)).toEqual(before);
    expect(nativeGrants.listGrants()).not.toContain(await nativeConsentKey('Three', imported));
  });

  it('actual draft flush and failed save do not persist grants; a successful file save does', async () => {
    const w = world = await nativeEditFixture(), text = code(); await w.write(text);
    const base = w.doc.base;
    if (base.kind !== 'document') throw new Error('Expected the fixture document base');
    const project = installFakeDocumentProject({ documents: [{ id: base.documentId, path: base.path, name: base.name }],
      files: { [base.path]: new Uint8Array(nativeByteGlb('original stored bytes')) } });
    try {
      const saved = vi.spyOn(nativeGrants, 'onSaved'), edits = vi.spyOn(nativeGrants, 'admitFromEdit');
      await w.doc.flushDraft(); expect(saved).not.toHaveBeenCalled(); expect(edits).not.toHaveBeenCalled();
      expect(nativeGrants.listGrants()).toEqual([]);
      await noteLoadedRevision(project.backend, base.path);
      const write = vi.spyOn(project.backend, 'writeDocument').mockRejectedValueOnce(new Error('write refused'));
      expect(await saveDocument(w.viewer, w.doc)).toMatchObject({ kind: 'error' });
      expect(saved).not.toHaveBeenCalled(); expect(nativeGrants.listGrants()).toEqual([]);
      write.mockRestore();
      expect(await saveDocument(w.viewer, w.doc)).toMatchObject({ kind: 'saved' });
      expect(saved).toHaveBeenCalledTimes(1);
      expect(nativeGrants.listGrants()).toContain(await nativeConsentKey('Three', text));
      const bytes = project.files.get(base.path)!;
      w.dispose(); world = await nativeEditFixture(new Uint8Array(bytes).buffer);
      await world.build(); expect(world.codes).toEqual([text]);
    } finally { project.restore(); }
  });

  it.each(['new', 'native-bytes', 'empty-bytes'] as const)('creation seam distinguishes %s without trusting a filename or source tag', async source => {
    const project = installFakeDocumentProject(), handle = await createTestViewer('webgl', { desRunner: false });
    const store = new SceneStore(handle.viewer);
    try {
      const bytes = source === 'new' ? undefined : source === 'native-bytes'
        ? new Uint8Array(nativeByteGlb(code())) : new Uint8Array(await buildEmptyGlbBlob().arrayBuffer());
      const created = await store['_createDocument'](`Created ${source}`, bytes);
      expect(created).not.toBeNull();
      await handle.viewer.loadModel('created.glb', { data: new Uint8Array(project.files.get(created!.relPath)!).buffer,
        preserveHierarchy: true, preserveAuthoringHierarchy: true });
      const id = handle.viewer.documentOpenId;
      completeNewEmptyOpening(project.backend, created!.documentId, handle.viewer.currentModelRoot, id);
      expect(nativeGrants.inspectOpening(id).status).toBe(source === 'new' ? 'always' : 'none');
      expect(nativeGrants.listGrants()).toEqual([]);
    } finally { store.dispose(); handle.dispose(); project.restore(); }
  });

  it('actual Save as writes a copy in the same opening without granting the source code or announcing a document change', async () => {
    const text = code(), w = world = await nativeEditFixture(nativeByteGlb(text)), base = w.doc.base;
    if (base.kind !== 'document') throw new Error('Expected document base');
    const project = installFakeDocumentProject({ documents: [{ id: base.documentId, path: base.path, name: base.name }],
      files: { [base.path]: new Uint8Array(nativeByteGlb(text)) } });
    try {
      await expect(w.build()).rejects.toMatchObject({ code: 'consent-required' });
      const before = nativeGrants.inspectOpening(w.openId), emit = vi.spyOn(w.viewer, 'emit');
      const outcome = await saveDocument(w.viewer, w.doc, { forceNamePrompt: true, requestName: async () => 'Native Copy' });
      expect(outcome).toMatchObject({ kind: 'saved', copied: true });
      expect(w.viewer.documentOpenId).toBe(w.openId);
      expect(nativeGrants.inspectOpening(w.openId)).toEqual(before);
      expect(emit.mock.calls.some(([event]) => event === 'document-opened')).toBe(false);
      expect(nativeGrants.listGrants()).toEqual([]); expect(w.codes).toEqual([]);
      if (outcome.kind !== 'saved' || !('relPath' in outcome)) throw new Error('Expected saved copy');
      // plan-2760 (LOP #992): a saved copy is a new document with a fresh id; the opening stays.
      expect(outcome.base).toMatchObject({ kind: 'document', path: outcome.relPath });
      expect((outcome.base as { documentId: string }).documentId).not.toBe(base.documentId);
      expect(outcome.relPath).not.toBe(base.path);
      expect(nativeGrants.inspectOpening(w.openId).requests).toHaveLength(1);
      const bytes = project.files.get(outcome.relPath)!;
      w.dispose(); world = await nativeEditFixture(new Uint8Array(bytes).buffer);
      await expect(world.build()).rejects.toMatchObject({ code: 'consent-required' });
    } finally { project.restore(); }
  });

  it('the actual library copy writes foreign GLB bytes and creates no new-model grant', async () => {
    const text = code(), project = installFakeDocumentProject({ id: 'prj_native_target' });
    const directory = new FakeDir('NativeLibrary');
    directory.seedText('project.json', JSON.stringify({ schemaVersion: 3, id: 'prj_native_library', name: 'Native library',
      canonicalName: 'native-library', documents: [{ id: 'native-file', path: 'native.glb', name: 'Native file' }] }));
    directory.seedBytes('native.glb', new Uint8Array(nativeByteGlb(text)));
    const loader = new LibraryProjectLoader({ factory: {
      folder: (handle, id) => new FolderBackend(handle, { writable: false, id: `folder:${id}` }),
      browser: () => null, remote: () => ({ readManifest: async () => null }) as unknown as ProjectBackend,
    }, getLinkedHandle: async () => asDirHandle(directory), hasReadPermission: async () => true, builtinBaseUrl: () => null });
    setLibraryProjectLoader(loader); installLibraryProjectsProvider(loader);
    try {
      loader.setProject({ schemaVersion: 3, id: 'prj_native_target', name: 'Target', libraries: [{ projectId: 'prj_native_library' }] } as RvProject);
      await loader.whenSettled();
      const spy = vi.spyOn(nativeGrants, 'admitFromEdit');
      const result = await copyLibraryDocumentIntoProject('prj_native_library', 'native-file');
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') throw new Error(result.message);
      const w = world = await nativeEditFixture(new Uint8Array(project.files.get(result.row.path)!).buffer);
      completeNewEmptyOpening(project.backend, result.row.id, w.viewer.currentModelRoot, w.openId);
      expect(nativeGrants.inspectOpening(w.openId).status).toBe('none');
      await expect(w.build()).rejects.toMatchObject({ code: 'consent-required' });
      expect(spy).not.toHaveBeenCalled(); expect(w.codes).toEqual([]); expect(nativeGrants.listGrants()).toEqual([]);
    } finally { uninstallLibraryProjectsProvider(); resetLibrarySourceRegistryForTests(); setLibraryProjectLoader(null); project.restore(); }
  });
});
