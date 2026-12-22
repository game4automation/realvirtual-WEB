// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Ctrl/Cmd+S → the ONE save path (plan-709 §3.2, phases 2–3).
 *
 * The shortcut is the second way to press Save — the card's button is the
 * first — and it is the one nothing was asserting. It lives on the editor
 * plugin's own `keydown` listener (`AssetEditorPlugin.onKeyDown`, registered on
 * `window` when the plugin enters editor mode), so it is NOT a React element
 * and there is nothing to render: this test registers the very listener
 * production registers and dispatches real keyboard events at it.
 *
 * What is pinned, and why each one is a way the wiring can rot silently:
 *
 *  - **exactly one save.** The handler routes into `runSaveFlow` →
 *    `saveDocument`, the same path the card's button uses, so the bytes land at
 *    the document's own identity-routed path. A duplicated listener or a
 *    branch that fell through would show up as a second write;
 *  - **`preventDefault`.** Without it the browser's own "save page" dialog
 *    opens over a 3D editor — a failure invisible to any test that only checks
 *    that a save happened;
 *  - **busy.** A second press during a multi-second bake (or key repeat) must
 *    not start a second writer. The guard is the `saving` set inside
 *    `saveDocument`, and this asserts the shortcut goes THROUGH it rather than
 *    around it — the write is held open so the second press genuinely lands
 *    mid-save;
 *  - **the guards.** Shift+Ctrl+S is not this shortcut, a keystroke inside a
 *    text field belongs to the field, and with nothing open nothing happens.
 *
 * The write goes to a fake backend (same shape as
 * `save-document-routing.test.ts`); the exporter and the thumbnail renderer are
 * stubbed because neither is what this file is about.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  /** Project path → stored text. The whole "disk" of this test. */
  files: new Map<string, string>(),
  projectId: 'prj_one' as string | null,
  /** While set, every write blocks on it — the held-open save. */
  hold: null as Promise<void> | null,
  entered: null as (() => void) | null,
}));

vi.mock('../src/core/project/project-store', async (original) => {
  const actual = await original<typeof import('../src/core/project/project-store')>();
  return { ...actual, getProjectStore: () => projectStore };
});

vi.mock('../src/core/editor/rv-asset-glb-export', async (original) => {
  const actual = await original<typeof import('../src/core/editor/rv-asset-glb-export')>();
  return {
    ...actual,
    exportAssetGlb: async (_root: unknown, name?: string) =>
      new TextEncoder().encode(`GLB:${name}`).buffer,
  };
});

// Thumbnails need a WebGL renderer and are best-effort in the code. `null` is
// the documented WebGPU path — no thumbnail write, no noise here.
// plan-776: the save reaches the renderer only through the thumbnail writer —
// one shared stand-in for it (tests/helpers/mock-thumbnail-write.ts).
vi.mock('../src/core/thumbnails/rv-thumbnail-write', async () =>
  (await import('./helpers/mock-thumbnail-write')).mockThumbnailWriteModule());

const writes: string[] = [];

const backend = {
  kind: 'browser' as const,
  id: 'backend-1',
  writable: true,
  isActive: true,
  // plan-736: one write surface. The precondition is accepted and ignored —
  // this file is about the shortcut, not about compare-and-swap.
  async writeDocument(
    ref: string | { path: string },
    bytes: Uint8Array,
    _opts: { expectedRevision: string },
  ) {
    const relPath = typeof ref === 'string' ? ref : ref.path;
    h.entered?.();
    if (h.hold) await h.hold;
    writes.push(relPath);
    const text = new TextDecoder().decode(bytes);
    h.files.set(relPath, text);
    return { revision: await revisionOfBytes(bytes) };
  },
  async readDocument(ref: string | { path: string }) {
    const relPath = typeof ref === 'string' ? ref : ref.path;
    const value = h.files.get(relPath);
    if (value === undefined) return null;
    const bytes = new TextEncoder().encode(value);
    return {
      bytes,
      meta: { id: '', name: relPath, path: relPath },
      revision: await revisionOfBytes(bytes),
    };
  },
  async readDocumentUrl(ref: string | { path: string }) {
    const relPath = typeof ref === 'string' ? ref : ref.path;
    const value = h.files.get(relPath);
    if (value === undefined) return null;
    const url = URL.createObjectURL(new Blob([value]));
    return { url, release: () => URL.revokeObjectURL(url) };
  },
  async listDocuments() {
    return [...h.files.keys()].map((path, i) => ({ id: `doc-${i}`, name: path, path }));
  },
};

const projectStore = {
  getBackend: () => backend,
  getProject: () => (h.projectId ? { id: h.projectId, documents: [] } : null),
};

import { AssetEditorPlugin } from '@rv-private/plugins/asset-editor/index';
import { forgetSavedRevisions, isSaving, subscribeSaveActivity } from '../src/core/editor/rv-save-document';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import type { AssetBase } from '../src/core/editor/rv-asset-document';
import {
  libraryDocumentBase,
} from '../src/core/editor/active-asset-store';

const idleTail = Promise.resolve();

// ─── Doubles ──────────────────────────────────────────────────────────────

const BELT: AssetBase = libraryDocumentBase('Custom/Belt.glb');

function makeDoc(base: AssetBase = BELT, name = 'Belt') {
  const markSavedCalls: AssetBase[] = [];
  const doc = {
    name,
    base,
    dirty: true,
    markSavedCalls,
    // plan-462 B3 — `saveDocument` takes a short-lived `save` lock on the document
    // before its first side effect. Three members, so this double stays a document;
    // the lock itself is covered by `rv-asset-document-lock.test.ts`.
    lockOwner: null,
    tryLock: () => ({ kind: 'save', token: Symbol('stub'), generation: 1 }),
    unlock: () => {},
    document: {
      whenIdle: () => idleTail,
      opCount: 2,
      runExclusive<T>(work: () => Promise<T>): Promise<T> { return work(); },
      markSaved(): void {},
    },
    async markSaved(next: AssetBase): Promise<void> {
      markSavedCalls.push(next);
      doc.base = next;
    },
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

/**
 * The plugin with just enough state for its key handler.
 *
 * `_handleEditorKeys` reads `doc`, `viewer` and `testSession` and nothing else,
 * so no scene, no renderer and no `init()` are needed — the same reason
 * `editor-draft-conflict.test.ts` drives `_resolveOpenPlan` on a bare instance.
 * The listener registered is the exact function the plugin registers itself.
 */
function mountKeyHandler(doc: ReturnType<typeof makeDoc> | null): () => void {
  mountedDoc = doc;
  const plugin = new AssetEditorPlugin();
  const internals = plugin as unknown as {
    viewer: unknown; doc: unknown; onKeyDown: (e: KeyboardEvent) => void;
  };
  internals.viewer = makeViewer();
  internals.doc = doc;
  window.addEventListener('keydown', internals.onKeyDown);
  return () => window.removeEventListener('keydown', internals.onKeyDown);
}

function pressS(
  opts: { ctrl?: boolean; meta?: boolean; shift?: boolean; from?: EventTarget } = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 's', code: 'KeyS',
    ctrlKey: opts.ctrl ?? false,
    metaKey: opts.meta ?? false,
    shiftKey: opts.shift ?? false,
    bubbles: true, cancelable: true,
  });
  (opts.from ?? document.body).dispatchEvent(event);
  return event;
}

/** Subscribe before a key press so even a synchronous busy transition is captured. */
function nextSave(doc: object) {
  let start!: () => void, finish!: () => void;
  const busy = new Promise<void>(resolve => { start = resolve; });
  const idle = new Promise<void>(resolve => { finish = resolve; });
  let started = false;
  const off = subscribeSaveActivity(() => {
    if (isSaving(doc)) { started = true; start(); }
    else if (started) { off(); finish(); }
  });
  return { busy, idle };
}

function whenSaveIdle(doc: object): Promise<void> {
  if (!isSaving(doc)) return Promise.resolve();
  return new Promise(resolve => {
    const off = subscribeSaveActivity(() => {
      if (!isSaving(doc)) { off(); resolve(); }
    });
  });
}

let unmount: (() => void) | null = null;
let mountedDoc: object | null = null;

beforeEach(() => {
  h.files.clear();
  h.files.set('library/Custom/Belt.glb', 'old bytes');
  h.projectId = 'prj_one';
  h.hold = null;
  h.entered = null;
  writes.length = 0;
  forgetSavedRevisions();
});

afterEach(async () => {
  unmount?.();
  unmount = null;
  // The save's idle notification joins post-save work before resetting test counters.
  if (mountedDoc) await whenSaveIdle(mountedDoc);
  mountedDoc = null;
});

// ─── The shortcut fires the one save path ─────────────────────────────────

describe('Ctrl/Cmd+S in the asset editor', () => {
  it('Ctrl+S saves the open document exactly once', async () => {
    const doc = makeDoc();
    unmount = mountKeyHandler(doc);

    const activity = nextSave(doc);
    const event = pressS({ ctrl: true });
    // Busy then idle notifications join the complete save, including post-save work.
    await activity.busy; await activity.idle;
    expect(doc.markSavedCalls).toHaveLength(1);

    // One press, one write — identity-routed to the document's own path
    // rather than somewhere the shortcut picked for itself.
    expect(writes).toEqual(['library/Custom/Belt.glb']);
    expect(h.files.get('library/Custom/Belt.glb')).toBe('GLB:Belt');
    // …and the browser's own save dialog never gets the chance.
    expect(event.defaultPrevented).toBe(true);
  });

  it('Cmd+S does the same on macOS', async () => {
    const doc = makeDoc();
    unmount = mountKeyHandler(doc);

    const activity = nextSave(doc);
    const event = pressS({ meta: true });
    // Busy then idle notifications join the complete save, including post-save work.
    await activity.busy; await activity.idle;
    expect(doc.markSavedCalls).toHaveLength(1);

    expect(writes).toEqual(['library/Custom/Belt.glb']);
    expect(event.defaultPrevented).toBe(true);
  });
});

// ─── Busy: the second press is not a second writer ────────────────────────

describe('Ctrl+S while a save is already running', () => {
  it('starts no second save, and the first one still completes', async () => {
    const doc = makeDoc();
    unmount = mountKeyHandler(doc);

    let release!: () => void;
    h.hold = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { h.entered = resolve; });
    const activity = nextSave(doc);

    pressS({ ctrl: true });
    // Busy notification and backend entry prove the first save is held mid-write.
    await activity.busy; await entered;
    expect(isSaving(doc)).toBe(true);
    expect(writes).toEqual([]);               // held at the write

    pressS({ ctrl: true });                   // impatient second press / key repeat
    // Dispatch returns after the busy guard handles the second key press synchronously.
    expect(writes).toEqual([]);               // no second writer slipped past

    release();
    h.hold = null;
    // The idle notification joins the released backend write and all post-save work.
    await activity.idle;
    expect(doc.markSavedCalls).toHaveLength(1);

    expect(writes).toEqual(['library/Custom/Belt.glb']);
    expect(doc.markSavedCalls).toHaveLength(1);
    // `markSaved` is no longer the save's last step: the post-save step
    // (thumbnail → document-saved → rescan, plan-777 P8) runs after it, inside
    // the same save, so the guard clears a few ticks later.
    // The captured idle transition above replaces polling for guard cleanup.
    expect(isSaving(doc)).toBe(false);
  });

  it('but a later press saves again once the first one finished', async () => {
    const doc = makeDoc();
    unmount = mountKeyHandler(doc);

    const first = nextSave(doc);
    pressS({ ctrl: true });
    // The first busy/idle transitions establish completion before another key press.
    await first.busy; await first.idle;
    expect(writes).toHaveLength(1);

    doc.dirty = true;
    const second = nextSave(doc);
    pressS({ ctrl: true });
    // The second busy/idle transitions join the later save without polling its write.
    await second.busy; await second.idle;
    expect(writes).toHaveLength(2);
  });
});

// ─── The guards ───────────────────────────────────────────────────────────

describe('Ctrl+S guards', () => {
  it('Shift+Ctrl+S is not this shortcut — nothing is saved or prevented', async () => {
    unmount = mountKeyHandler(makeDoc());

    const event = pressS({ ctrl: true, shift: true });
    // Dispatch returns after the Shift shortcut guard has handled this event synchronously.

    expect(event.defaultPrevented).toBe(false);
    expect(writes).toEqual([]);
  });

  it('a keystroke inside a text field belongs to the field', async () => {
    unmount = mountKeyHandler(makeDoc());
    const input = document.createElement('input');
    document.body.appendChild(input);
    try {
      const event = pressS({ ctrl: true, from: input });
      // Dispatch returns after the text-field guard has handled this event synchronously.

      expect(event.defaultPrevented).toBe(false);
      expect(writes).toEqual([]);
    } finally {
      input.remove();
    }
  });

  it('does nothing when no document is open', async () => {
    unmount = mountKeyHandler(null);

    const event = pressS({ ctrl: true });
    // Dispatch returns after the missing-document guard has handled this event synchronously.

    expect(event.defaultPrevented).toBe(false);
    expect(writes).toEqual([]);
  });
});
