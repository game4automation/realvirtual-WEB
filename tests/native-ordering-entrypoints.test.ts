// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Scene } from 'three';
import type { AssetDocument as AssetDocumentType } from '../src/core/editor/rv-asset-document';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import { LoadAbortedError } from '../src/core/engine/rv-scene-loader';
import { loadBakedGLB } from './helpers/load-baked-glb';
import type * as inventory from '../src/core/engine/rv-native-byte-admission';
import type * as composition from '../src/core/engine/rv-glb-compose';
import { parseGlbCollectingResources } from '../src/core/engine/rv-binary-resources';
import { nativeByteGlb, nativeByteMacro } from './helpers/native-byte-glb';
import { saveDocument, forgetSavedRevisions } from '../src/core/editor/rv-save-document';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { itemsToAssetImports } from '../src/core/import/rv-import-asset';
import type * as trust from '../src/core/engine/rv-script-trust';

const h = vi.hoisted(() => ({ events: [] as string[], grantError: false,
  admission: undefined as typeof inventory | undefined,
  composition: undefined as typeof composition | undefined,
  bytes: vi.fn<typeof inventory.intakeNativeBytesIfPresent>(),
  glb: vi.fn<typeof inventory.intakeNativeGlbIfPresent>(),
  hasReferences: vi.fn<typeof composition.hasReferences>(),
  compose: vi.fn<typeof composition.compose>(),
  recordFetchedBytes: vi.fn<typeof trust.recordFetchedBytes>(),
  write: vi.fn(async () => { h.events.push('write'); return { revision: 'next' }; }),
  finishLibrary: vi.fn(async () => { h.events.push('finish-library'); return { ok: true }; }),
}));
// Browser ESM namespaces cannot be spied on. Delegate to the real admission by
// default, and hold only the native boundary when checking a superseded load.
// Load the original in setup: admission and binary-resources import each other,
// so awaiting importOriginal inside this factory would re-enter the same mock.
vi.mock('../src/core/engine/rv-native-byte-admission', () => ({
  hasNativeByteInput: (...args: Parameters<typeof inventory.hasNativeByteInput>) => h.admission!.hasNativeByteInput(...args),
  hasNativeGlb: (...args: Parameters<typeof inventory.hasNativeGlb>) => h.admission!.hasNativeGlb(...args),
  intakeNativeBytesIfPresent: h.bytes,
  intakeNativeGlbIfPresent: h.glb,
}));
vi.mock('../src/core/engine/rv-glb-compose', async original => {
  const actual = h.composition = await original<typeof composition>();
  return { ...actual, hasReferences: h.hasReferences, compose: h.compose };
});
vi.mock('../src/core/engine/rv-script-trust', async original => {
  const trust = await original<typeof import('../src/core/engine/rv-script-trust')>();
  h.recordFetchedBytes.mockImplementation(trust.recordFetchedBytes);
  return { ...trust, recordFetchedBytes: h.recordFetchedBytes };
});
const backend = { kind: 'browser', id: 'ordering-library', writable: true, isActive: true,
  writeDocument: h.write, readDocument: async () => null };
vi.mock('../src/core/project/project-store', () => ({ getProjectStore: () => ({
  getBackend: () => backend, getProject: () => ({ id: 'project-A', documents: [] }),
}) }));
vi.mock('../src/core/library/library-save-target', () => ({ librarySaveBackend: () => backend, libraryLabelOf: () => 'Library B' }));
vi.mock('../src/core/library/library-document-edit', () => ({ finishLibraryDocumentSave: h.finishLibrary }));
vi.mock('../src/core/project/rv-native-document-state', async original => {
  const state = await original<typeof import('../src/core/project/rv-native-document-state')>();
  const completeNativeDocumentSave = () => { h.events.push('grants'); if (h.grantError) throw new Error('grant storage failed'); };
  const { nativeLifecycleHooks } = await import('../src/core/project/rv-native-lifecycle-hooks');
  nativeLifecycleHooks.document = { ...state, completeNativeDocumentSave };
  return { ...state, completeNativeDocumentSave };
});
vi.mock('../src/core/editor/rv-asset-glb-export', async original => ({
  ...await original<typeof import('../src/core/editor/rv-asset-glb-export')>(),
  exportAssetGlb: async () => new ArrayBuffer(4),
}));
vi.mock('../src/core/import/rv-import-weld', async original => ({
  ...await original<typeof import('../src/core/import/rv-import-weld')>(),
  weldCadImport: async (glb: ArrayBuffer, cadlink: unknown) => ({ glb, cadlink }),
}));
vi.mock('../src/core/import/rv-cad-glb-cache', async original => ({
  ...await original<typeof import('../src/core/import/rv-cad-glb-cache')>(), putCadGlb: async () => 'memory',
}));

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
// Wait until static mock factories have resolved before loading the original
// admission module (its binary-resources dependency re-enters the mock).
h.admission = await vi.importActual<typeof inventory>('../src/core/engine/rv-native-byte-admission');
await Promise.all([
  import('../src/core/engine/rv-native-byte-intake'),
  import('../src/core/engine/rv-merge-primitives'),
  import('../src/core/project/rv-native-document-state'),
]);
beforeEach(() => {
  h.bytes.mockReset().mockImplementation(h.admission!.intakeNativeBytesIfPresent);
  h.glb.mockReset().mockImplementation(h.admission!.intakeNativeGlbIfPresent);
  h.hasReferences.mockReset().mockImplementation(h.composition!.hasReferences);
  h.compose.mockReset().mockImplementation(h.composition!.compose);
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); h.events.length = 0; h.grantError = false; forgetSavedRevisions(); });

describe('native ordering at the load/import/save entry points', () => {
  it('2: main-load render hints are read in the intake caller tick for Sandbox bytes', async () => {
    const checkpoint = deferred<boolean>(), original = h.admission!.intakeNativeBytesIfPresent;
    h.bytes.mockImplementationOnce((id, input, main, current) => {
      let read = false;
      Object.defineProperty(input.root!.userData, 'realvirtual.SuppressGround', { configurable: true, get: () => { read = true; return false; } });
      const pending = original(id, input, main, current);
      expect(pending).toBeUndefined(); queueMicrotask(() => checkpoint.resolve(read));
      return pending;
    });
    const loading = loadBakedGLB('blob:ordering-sandbox', new Scene(), { data: nativeByteGlb('sandbox', { runtime: 'Sandbox' }), loadKinematicsSidecar: false });
    expect(await checkpoint.promise).toBe(true);
    const result = await loading; result.root.removeFromParent(); result.bakedAsset!.dispose();
  });

  it('2: composition without native code starts mesh processing in the intake caller tick', async () => {
    const checkpoint = deferred<boolean>(), stopped = new Error('mesh processing reached'), original = h.admission!.intakeNativeBytesIfPresent;
    h.hasReferences.mockReturnValue(true);
    h.compose.mockResolvedValueOnce({ deferred: [], frames: [{}] } as unknown as composition.ComposeResult);
    let calls = 0, processed = false;
    h.bytes.mockImplementation((id, input, main, current) => {
      const pending = original(id, input, main, current);
      expect(pending).toBeUndefined();
      if (++calls === 2) {
        vi.spyOn(input.root!, 'traverse').mockImplementationOnce(() => { processed = true; throw stopped; });
        queueMicrotask(() => checkpoint.resolve(processed));
      }
      return pending;
    });
    const loading = loadBakedGLB('blob:ordering-composed-sandbox', new Scene(), {
      data: nativeByteGlb('sandbox', { runtime: 'Sandbox' }), loadKinematicsSidecar: false,
    });
    const rejected = expect(loading).rejects.toBe(stopped);
    expect(await checkpoint.promise).toBe(true); await rejected;
  });

  it.each(['main', 'composition'])('2: %s intake aborts before later tree effects when the load is superseded', async phase => {
    let abort = false;
    const entered = deferred(), gate = deferred();
    let root: Group | undefined, hintRead = false, calls = 0;
    if (phase === 'composition') {
      h.hasReferences.mockReturnValue(true);
      h.compose.mockImplementationOnce(async () => ({
        frames: [{ renamedNodes: new Map(), referenceNode: new Group(), subtreeRoot: new Group(), gltfNodeIndices: new Map(),
          gltfNodeNames: [], sourceKey: 'child', occurrence: 'child', ownSignatureState: 'none', effectiveState: 'none' }],
        deferred: [], orphanedOverrides: [], droppedTransforms: [], missing: [], updated: [], loads: 0, dispose() {},
      } as unknown as composition.ComposeResult));
    }
    h.bytes.mockImplementation((_id, input) => {
      calls++;
      if (phase === 'composition' && calls === 1) return;
      root = input.root as Group;
      if (phase === 'main') Object.defineProperty(root.userData, 'realvirtual.SuppressGround', { configurable: true,
        get: () => { hintRead = true; return false; } });
      else vi.spyOn(root, 'traverse').mockImplementation(() => { hintRead = true; });
      entered.resolve(); return gate.promise;
    });
    const loading = loadBakedGLB('blob:ordering-native', new Scene(), { data: nativeByteGlb('native'), loadKinematicsSidecar: false, shouldAbort: () => abort });
    const rejected = expect(loading).rejects.toBeInstanceOf(LoadAbortedError);
    await entered.promise; abort = true; gate.resolve(); await rejected;
    expect(root).toBeDefined(); expect(hintRead).toBe(false);
    root?.removeFromParent();
  });

  it('additional parser: code-free bytes start the existing primitive merge before a new intake microtask', async () => {
    const root = new Group(), parsed = deferred<{ scene: Group; parser: { readonly associations: Map<never, never> } }>();
    let associationsRead = false;
    const gltf = { scene: root, parser: { get associations() { associationsRead = true; return new Map<never, never>(); } } };
    const parsing = parseGlbCollectingResources(nativeByteGlb('sandbox', { runtime: 'Sandbox' }),
      'ordering-parser', { parseAsync: () => parsed.promise });
    expect(associationsRead).toBe(false);
    // The existing merge helper reads scene/associations before its own import.
    // Resolving this loader queues the parse continuation before our checkpoint.
    parsed.resolve(gltf);
    await Promise.resolve();
    expect(associationsRead).toBe(true);
    await parsing;
  });

  it('additional catalog import records provenance in the original body-read continuation', async () => {
    const body = deferred<ArrayBuffer>(), entered = deferred();
    const response = { ok: true, arrayBuffer: () => { entered.resolve(); return body.promise; } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response as Response);
    const record = h.recordFetchedBytes;
    const importing = itemsToAssetImports([{ kind: 'catalog', entries: [{ name: 'Part', glbUrl: '/part.glb' } as never] }]);
    await entered.promise;
    body.resolve(nativeByteGlb('sandbox', { runtime: 'Sandbox' }));
    await Promise.resolve();
    expect(record).toHaveBeenCalledTimes(1);
    expect((await importing)[0].suggestedName).toBe('Part');
  });

  it('additional inline macro import updates metadata before returning for a code-free macro', async () => {
    const viewer = { documentOpenId: 61, currentModelRoot: new Group() }, book = { macros: new Map(), touched: false };
    const doc = { markMetaDirty: vi.fn() }, tools = new McpMacroTools(() => viewer as never);
    Object.assign(tools, { _book: () => ({ book, doc, name: 'Asset' }) });
    const pending = tools.webMacroImport(undefined, JSON.stringify(nativeByteMacro('editor.setField', {
      path: 'Asset/Drive', componentType: 'Drive', fieldName: 'Speed', valueJson: '1',
    })));
    expect(book.macros.has('loaded')).toBe(true); expect(doc.markMetaDirty).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await pending)).not.toHaveProperty('error');
  });

  it('additional native macro import aborts after the intake wait if the opening changed', async () => {
    const viewer = { documentOpenId: 61, currentModelRoot: new Group() }, book = { macros: new Map(), touched: false };
    const doc = { markMetaDirty: vi.fn() }, tools = new McpMacroTools(() => viewer as never), entered = deferred(), gate = deferred();
    Object.assign(tools, { _book: () => ({ book, doc, name: 'Asset' }) });
    h.bytes.mockImplementationOnce(() => { entered.resolve(); return gate.promise; });
    const pending = tools.webMacroImport(undefined, JSON.stringify(nativeByteMacro('editor.parametricDraft', {
      definition: { Runtime: 'Three', Code: 'native' },
    })));
    await entered.promise; viewer.documentOpenId++; viewer.currentModelRoot = new Group(); gate.resolve();
    expect(JSON.parse(await pending)).toHaveProperty('error', 'The importing document changed');
    expect(book.macros.size).toBe(0); expect(doc.markMetaDirty).not.toHaveBeenCalled();
  });

  function cadFixture() {
    const viewer = { documentOpenId: 41, currentModelRoot: new Group() };
    viewer.currentModelRoot.name = 'Asset';
    // Planned apply is now the CAD op dispatch.
    const applyOp = vi.fn(async () => 'Asset/Import.glb'), payload = vi.fn();
    const doc = { viewer, _assertUnlocked: vi.fn(),
      executor: { provideCadPayload: payload, releaseCadPayload: vi.fn() }, _doc: { applyPlanned: applyOp } };
    const cadlink = { File: 'Import.glb', Sha256: 'ordering', Quality: 'fine', Converter: 'gltf' };
    return { viewer, doc, applyOp, payload, cadlink };
  }

  it('3: code-free CAD import provides its payload and op in the intake caller tick', async () => {
    const { doc, applyOp, payload, cadlink } = cadFixture(), checkpoint = deferred<boolean>();
    const original = h.admission!.intakeNativeGlbIfPresent;
    h.glb.mockImplementationOnce((...args) => {
      const pending = original(...args); expect(pending).toBeUndefined();
      queueMicrotask(() => checkpoint.resolve(payload.mock.calls.length === 1 && applyOp.mock.calls.length === 1));
      return pending;
    });
    const importing = AssetDocument.prototype.importCad.call(doc as unknown as AssetDocumentType,
      { glb: nativeByteGlb('sandbox', { runtime: 'Sandbox' }), cadlink } as never, { root: new Group() });
    expect(await checkpoint.promise).toBe(true); await importing;
  });

  it.each(['opening', 'root'])('3: CAD import switched by %s while intake waits leaves no payload or op', async changed => {
    const { viewer, doc, applyOp, payload, cadlink } = cadFixture(), entered = deferred(), gate = deferred();
    h.glb.mockImplementationOnce(() => { entered.resolve(); return gate.promise; });
    const importing = AssetDocument.prototype.importCad.call(doc as unknown as AssetDocumentType,
      { glb: nativeByteGlb('native'), cadlink } as never, { root: new Group() });
    const rejected = expect(importing).rejects.toThrow('editing document changed');
    await entered.promise;
    if (changed === 'opening') viewer.documentOpenId++;
    else viewer.currentModelRoot = new Group();
    gate.resolve(); await rejected;
    expect(payload).not.toHaveBeenCalled(); expect(applyOp).not.toHaveBeenCalled();
  });

  it('5: a failed grant update after the library write and finish still returns saved', async () => {
    await import('../src/core/project/rv-native-document-state');
    h.grantError = true; vi.spyOn(console, 'warn').mockImplementation(() => {});
    const base = { kind: 'libraryDocument' as const, libraryProjectId: 'library-B', documentId: 'part', path: 'part.glb', name: 'Part' };
    const doc = { base, name: 'Part', dirty: true, lockOwner: null,
      tryLock: () => ({ kind: 'save', token: Symbol('save'), generation: 1 }), unlock() {},
      document: { whenIdle: async () => {}, opCount: 0, runExclusive: (work: () => Promise<unknown>) => work(), markSaved() {} },
      markSaved: async () => {},
    };
    const viewer = { documentOpenId: 41, currentModelRoot: new Group(), getPlugin: () => undefined,
      holdRendering: () => () => {}, emit() {} };
    const result = await saveDocument(viewer as never, doc as never);
    expect(result).toMatchObject({ kind: 'saved', relPath: 'part.glb' });
    expect(h.events).toEqual(['write', 'finish-library', 'grants']);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('grants could not be updated'), expect.any(Error));
  });
});
