// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { vi } from 'vitest';
import type { AssetBase } from '../../src/core/editor/rv-asset-document';
import { saveDocument } from '../../src/core/editor/rv-save-document';

/** Drive the real unbound save and manifest writer with a minimal editor session. */
export function editorCopy(base: AssetBase) {
  const viewer = {
    currentModelRoot: { name: 'root' }, emit() {}, getPlugin: () => undefined,
    holdRendering: () => () => {},
  };
  const doc = {
    base, name: 'Alpha', dirty: true, isBound: false, whenIdle: async () => {},
    lockOwner: null, tryLock: () => ({ kind: 'save', token: Symbol(), generation: 1 }), unlock() {},
    adoptDocumentRename(next: AssetBase, name: string) { doc.base = next; doc.name = name; },
    markSaved: vi.fn(async (next: AssetBase) => { doc.base = next; doc.dirty = false; }),
    document: {
      whenIdle: async () => {}, opCount: 0, markSaved: vi.fn(),
      runExclusive: <T>(work: () => Promise<T>) => work(),
    },
  };
  const saveInPlace = () => saveDocument(viewer as never, doc as never);
  return { doc, saveInPlace, save: () => saveDocument(viewer as never, doc as never, {
    forceNamePrompt: base.kind === 'document', requestName: async () => 'Beta',
  }) };
}
