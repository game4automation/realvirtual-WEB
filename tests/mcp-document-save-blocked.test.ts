// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * mcp-document-save-blocked.test.ts — `web_document_save` never answers `saved: true`
 * under a blocked save verb.
 *
 * Found in an AI-driven modelling session (2026-11-20): the asset editor held the open
 * document, the planner had none, and the tool answered
 * `{"saved":true,"saveVerb":"blocked","saveReason":"Nothing is open."}`. The agent took the
 * `saved: true` and moved on; nothing had been written.
 *
 * The scene store is a recording fake (the tool calls the singleton at module level); the
 * verb comes from the real `decideSaveVerb`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  snapshot: { draft: null as unknown, transient: false },
}));

vi.mock('../src/core/hmi/scene/scene-store-singleton', () => {
  const store = {
    getSnapshot: () => h.snapshot,
    openDocumentId: null,
    save: async () => { h.calls.push('save'); return 'no-op'; },
    saveAs: async (name: string) => { h.calls.push(`saveAs:${name}`); return 'doc_saved_as'; },
  };
  return { getSceneStore: () => store, initSceneStore: () => store };
});

import { McpSceneTools } from '../src/plugins/mcp-bridge/rv-mcp-scene-tools';
import { setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';

const save = async (name = ''): Promise<Record<string, unknown>> =>
  JSON.parse(await new McpSceneTools(() => undefined).webDocumentSave(name));

afterEach(() => {
  h.calls.length = 0;
  h.snapshot = { draft: null, transient: false };
  setActiveAssetContext(null);
});

describe('web_document_save under a blocked save verb', () => {
  it('nothing open: no write, saved is false and the reason is the error', async () => {
    for (const name of ['', 'Copy']) {
      const r = await save(name);
      expect(r).toMatchObject({ saved: false, saveVerb: 'blocked', saveReason: 'Nothing is open.' });
      expect(r.error).toBe('Nothing is open.');
    }
    expect(h.calls).toEqual([]);
  });

  it('the asset editor holds the document: the refusal names web_editor_save', async () => {
    setActiveAssetContext({ viewer: {}, doc: {} } as unknown as ActiveAssetContext);
    const r = await save();
    expect(r).toMatchObject({ saved: false, saveVerb: 'blocked' });
    expect(String(r.error)).toContain('web_editor_save');
    expect(h.calls).toEqual([]);
  });

  it('an open document whose save in place is blocked: refused in place, a named save still works', async () => {
    // Open, but blocked for another reason (here: no writable project behind it; a transient
    // workspace takes the same path and its reason points at "Save as…").
    h.snapshot = { draft: {}, transient: true };
    const inPlace = await save();
    expect(inPlace).toMatchObject({ saved: false, saveVerb: 'blocked' });
    expect(inPlace.saveReason).not.toBe('Nothing is open.');
    expect(inPlace.error).toBe(inPlace.saveReason);
    expect(h.calls).toEqual([]);

    // The blocked verb describes the save in place; the named save is the way out it points to.
    const named = await save('Kept');
    expect(named).toMatchObject({ saved: true, documentId: 'doc_saved_as', name: 'Kept' });
    expect(named.saveVerb).not.toBe('blocked');
    expect(h.calls).toEqual(['saveAs:Kept']);
  });
});
