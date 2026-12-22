// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-710 §9.7 / F6 — the compare-and-swap token starts at the LOAD.
 *
 * plan-709 gave every write an `expectedRevision` and named the gap it did not
 * close, in its own module header: "a change made by ANOTHER TAB before this
 * session's first save of a path is not detected, because nothing records a
 * revision at load time yet."
 *
 * That gap had teeth. The first save formed its precondition by reading the
 * file *at save time* — so if another tab had written in the meantime, this tab
 * read THEIR bytes, adopted their revision as its own expectation, and the
 * compare-and-swap passed. The one mechanism meant to prevent silent
 * overwriting waved the silent overwrite through, and only for the case it was
 * most needed: the user who opened a file, worked on it, and saved once.
 *
 * `noteLoadedRevision()` closes it, and these tests are the difference:
 *   1. what was LOADED becomes the first save's expectation;
 *   2. a foreign write between load and first save is a CONFLICT, and the
 *      stored bytes stay the other writer's;
 *   3. the later saves plan-709 already covered keep working from what this
 *      session wrote last.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  /** Project path → stored text. The whole "disk" of these tests. */
  files: new Map<string, string>(),
  projectId: 'prj_one' as string | null,
}));

vi.mock('../src/core/project/project-store', () => ({
  getProjectStore: () => store,
}));

vi.mock('../src/core/project/rv-scene-record', async (original) => {
  const actual = await original<typeof import('../src/core/project/rv-scene-record')>();
  return { ...actual, revisionOfBytes: vi.fn(actual.revisionOfBytes) };
});

vi.mock('../src/core/editor/rv-asset-glb-export', async (original) => {
  const actual = await original<typeof import('../src/core/editor/rv-asset-glb-export')>();
  return {
    ...actual,
    exportAssetGlb: async (_root: unknown, name?: string) =>
      new TextEncoder().encode(`GLB:${name}`).buffer,
  };
});

// plan-776: the save reaches the renderer only through the thumbnail writer —
// one shared stand-in for it (tests/helpers/mock-thumbnail-write.ts).
vi.mock('../src/core/thumbnails/rv-thumbnail-write', async () =>
  (await import('./helpers/mock-thumbnail-write')).mockThumbnailWriteModule());

const writes: { path: string; expected: string | null | undefined }[] = [];

function makeBackend(id: string) {
  return {
    kind: 'browser' as const,
    id,
    writable: true,
    isActive: true,
    async writeDocument(
      ref: string | { path: string },
      bytes: Uint8Array,
      opts: { expectedRevision: string },
    ) {
      const relPath = typeof ref === 'string' ? ref : ref.path;
      const actual = h.files.has(relPath) ? await revisionOf(h.files.get(relPath)!) : null;
      // plan-736: 'any' / 'create' / a revision, in place of undefined / null.
      const expected = opts.expectedRevision === 'any'
        ? undefined
        : opts.expectedRevision === 'create' ? null : opts.expectedRevision;
      if (expected !== undefined && expected !== actual) {
        const { SceneRevisionConflictError } =
          await import('../src/core/project/rv-scene-record');
        throw new SceneRevisionConflictError(relPath, expected, actual);
      }
      writes.push({ path: relPath, expected });
      const text = new TextDecoder().decode(bytes);
      h.files.set(relPath, text);
      return { revision: await revisionOf(text) };
    },
    async readDocument(ref: string | { path: string }) {
      const relPath = typeof ref === 'string' ? ref : ref.path;
      const value = h.files.get(relPath);
      if (value === undefined) return null;
      return {
        bytes: new TextEncoder().encode(value),
        meta: { id: '', name: relPath, path: relPath },
        revision: await revisionOf(value),
      };
    },
    async readDocumentUrl(relPath: string) {
      const value = h.files.get(relPath);
      if (value === undefined) return null;
      const url = URL.createObjectURL(new Blob([value]));
      return { url, release: () => URL.revokeObjectURL(url) };
    },
    async listDocuments() {
      return [...h.files.keys()].map((path, i) => ({ id: `doc-${i}`, name: path, path }));
    },
  };
}

let backend = makeBackend('backend-1');

const store = {
  getBackend: () => backend,
  getProject: () => (h.projectId ? { id: h.projectId, documents: [] } : null),
};

import {
  saveDocument,
  noteLoadedRevision,
  forgetSavedRevisions,
} from '../src/core/editor/rv-save-document';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import type { AssetBase } from '../src/core/editor/rv-asset-document';
import {
  libraryDocumentBase,
} from '../src/core/editor/active-asset-store';

async function revisionOf(value: string): Promise<string> {
  // The backend owns hashing; count only additional hashes by its callers.
  const actual = await vi.importActual<typeof import('../src/core/project/rv-scene-record')>(
    '../src/core/project/rv-scene-record');
  return actual.revisionOfBytes(new TextEncoder().encode(value));
}

// ─── Doubles ──────────────────────────────────────────────────────────────

function makeDoc(base: AssetBase, name = 'Belt') {
  const doc = {
    name,
    base,
    dirty: true,
    // plan-462 B3 — `saveDocument` takes a short-lived `save` lock on the document
    // before its first side effect. Three members, so this double stays a document;
    // the lock itself is covered by `rv-asset-document-lock.test.ts`.
    lockOwner: null,
    tryLock: () => ({ kind: 'save', token: Symbol('stub'), generation: 1 }),
    unlock: () => {},
    document: {
      opCount: 3,
      runExclusive<T>(work: () => Promise<T>): Promise<T> { return work(); },
      markSaved(): void {},
    },
    async markSaved(next: AssetBase): Promise<void> { doc.base = next; },
  };
  return doc;
}

function makeViewer() {
  return {
    holdRendering: () => () => {},
    currentModelRoot: { name: 'Belt' },
    renderer: {},
    scene: {},
    emit: () => {},
    getPlugin: () => undefined,
  };
}

const save = (doc: ReturnType<typeof makeDoc>) =>
  saveDocument(makeViewer() as never, doc as never, {});

const LIB_PATH = 'library/Custom/Belt.glb';
const libraryBase: AssetBase = libraryDocumentBase('Custom/Belt.glb');

beforeEach(() => {
  h.files.clear();
  h.projectId = 'prj_one';
  backend = makeBackend('backend-1');
  writes.length = 0;
  forgetSavedRevisions();
  vi.mocked(revisionOfBytes).mockClear();
});

// ─── The fix ──────────────────────────────────────────────────────────────

describe('the load records the revision (F6)', () => {
  it('uses the loaded record revision without hashing its bytes again (S1)', async () => {
    h.files.set(LIB_PATH, 'ORIGINAL');
    const loadedRevision = await revisionOf('ORIGINAL');

    await noteLoadedRevision(backend as never, LIB_PATH);
    expect(vi.mocked(revisionOfBytes)).not.toHaveBeenCalled();
    expect((await save(makeDoc(libraryBase))).kind).toBe('saved');
    expect(writes[0].expected).toBe(loadedRevision);
  });

  it('chains on the written raw-byte revision without a second hash (S1)', async () => {
    h.files.set(LIB_PATH, 'ORIGINAL');
    await noteLoadedRevision(backend as never, LIB_PATH);
    const doc = makeDoc(libraryBase);

    expect((await save(doc)).kind).toBe('saved');
    const writtenRevision = await revisionOf(h.files.get(LIB_PATH)!);
    expect(vi.mocked(revisionOfBytes)).not.toHaveBeenCalled();

    expect((await save(doc)).kind).toBe('saved');
    expect(writes[1].expected).toBe(writtenRevision);
    expect(vi.mocked(revisionOfBytes)).not.toHaveBeenCalled();
  });

  it('the FIRST save is checked against what was loaded', async () => {
    h.files.set(LIB_PATH, 'ORIGINAL');
    const loadedRevision = await revisionOf('ORIGINAL');

    await noteLoadedRevision(backend as never, LIB_PATH);
    const result = await save(makeDoc(libraryBase));

    expect(result.kind).toBe('saved');
    expect(writes).toHaveLength(1);
    // Not "whatever was there when I got round to saving" — what the user
    // actually opened.
    expect(writes[0].expected).toBe(loadedRevision);
  });

  it('a foreign write between load and first save is a CONFLICT, not an overwrite', async () => {
    h.files.set(LIB_PATH, 'ORIGINAL');
    await noteLoadedRevision(backend as never, LIB_PATH);

    // Another tab (or an editor in the project folder) commits first.
    h.files.set(LIB_PATH, 'SOMEBODY ELSE');

    const result = await save(makeDoc(libraryBase));

    expect(result.kind).toBe('conflict');
    // The decisive assertion: THEIR bytes are still there. Before this fix the
    // save read those very bytes to build its own precondition and wrote over
    // them, reporting success.
    expect(h.files.get(LIB_PATH)).toBe('SOMEBODY ELSE');
  });

  it('without a recorded load the pre-plan-710 behaviour still applies', async () => {
    // The path this session never read — a copy into a fresh name, an import,
    // anything that was not opened. The precondition is then formed from the
    // stored bytes, which is exactly the plan-709 fallback and is safe *inside*
    // this tab through the per-backend write queue.
    h.files.set(LIB_PATH, 'ORIGINAL');
    const result = await save(makeDoc(libraryBase));

    expect(result.kind).toBe('saved');
    expect(writes[0].expected).toBe(await revisionOf('ORIGINAL'));
  });

  it('a path that holds nothing writes create-only, never unconditionally', async () => {
    await noteLoadedRevision(backend as never, LIB_PATH);   // nothing stored yet
    const result = await save(makeDoc(libraryBase));

    expect(result.kind).toBe('saved');
    // `null` — "expect nothing to be there" — is a precondition of its own, and
    // is what stops a create from silently replacing a file that appeared in
    // between.
    expect(writes[0].expected).toBeNull();
  });

  it('later saves keep chaining on what this session wrote last', async () => {
    h.files.set(LIB_PATH, 'ORIGINAL');
    await noteLoadedRevision(backend as never, LIB_PATH);

    const doc = makeDoc(libraryBase);
    await save(doc);
    const afterFirst = await revisionOf(h.files.get(LIB_PATH)!);

    writes.length = 0;
    await save(doc);

    expect(writes[0].expected).toBe(afterFirst);
  });

  it('never fails an open: an unreadable path leaves the ledger empty', async () => {
    const broken = {
      ...makeBackend('backend-broken'),
      readDocument: async () => { throw new Error('disk went away'); },
    };
    // The load must not blow up because a revision could not be taken — a
    // missing CAS token degrades to plan-709 behaviour, never to a failed open.
    await expect(noteLoadedRevision(broken as never, LIB_PATH)).resolves.toBeUndefined();
  });

  it('a revision from one backend is never handed to another', async () => {
    h.files.set(LIB_PATH, 'ORIGINAL');
    await noteLoadedRevision(backend as never, LIB_PATH);

    // A project switch replaces the backend object. Its entries stop matching
    // rather than leaking a revision from one project into a write against
    // another — the ledger is keyed by backend id for exactly this.
    backend = makeBackend('backend-2');
    h.files.set(LIB_PATH, 'DIFFERENT PROJECT, SAME PATH');

    const result = await save(makeDoc(libraryBase));
    // Re-read under the new backend, so this succeeds rather than reporting a
    // phantom conflict against the OTHER project's revision.
    expect(result.kind).toBe('saved');
  });
});
