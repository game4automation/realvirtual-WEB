// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 P1b B — direct callbacks do not lead into a project while the page is session-only.
 *
 * The command allowlist alone is not enough: the card's Save, its menu verbs, Save as, the download fallback
 * behind a refused save and Ctrl+S call their code directly. Each of them asks the policy at its own place.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetSessionPolicyForTest, SESSION_ONLY_REASON, setManifestSessionOnly } from '../src/core/rv-session-policy';
import { decideSaveVerb, saveDocument } from '../src/core/editor/rv-save-document';
import { downloadAssetGlbOrAsk } from '../src/core/hmi/scene/asset-glb-download';
import {
  resetActiveDocumentViewForTests, resolveActiveDocumentView, setActiveDocumentView, type ActiveDocumentView,
} from '../src/core/editor/active-document-view';
import type { RVViewer } from '../src/core/rv-viewer';

const h = vi.hoisted(() => ({ download: vi.fn(async () => true) }));
vi.mock('../src/core/editor/rv-asset-library-save', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/editor/rv-asset-library-save')>(),
  downloadAssetGlb: h.download,
}));

const verb = (id: string) => ({ id, label: id, run: vi.fn(async () => undefined) });

function view(): ActiveDocumentView {
  return {
    name: 'Cell', crumbs: [], dirty: true, busy: false, stackDirty: true, stale: false, saveVerb: 'save',
    sourceMode: 'editor',
    actions: {
      save: vi.fn(async () => ({ status: 'saved' as const })),
      menu: [verb('save-as'), verb('rename'), verb('download'), verb('save-into-model'), verb('discard')],
    },
  };
}

beforeEach(() => { _resetSessionPolicyForTest(); resetActiveDocumentViewForTests(); h.download.mockClear(); });
afterEach(() => { _resetSessionPolicyForTest(); resetActiveDocumentViewForTests(); });

describe('session-only: no way into a project through a direct callback', () => {
  it('the save verb is blocked with the session reason, before any project or backend question', () => {
    setManifestSessionOnly({ app: { sessionOnly: true } });
    expect(decideSaveVerb({ lineage: 'planner', open: true, transient: false }, null)).toEqual({ verb: 'blocked', reason: SESSION_ONLY_REASON });
    expect(decideSaveVerb({ lineage: 'planner', open: false, transient: false }, null)).toEqual({ verb: 'blocked', reason: SESSION_ONLY_REASON });
  });

  it('saveDocument (Ctrl+S, the card, MCP) is refused and writes nothing', async () => {
    setManifestSessionOnly({ app: { sessionOnly: true } });
    expect(await saveDocument(null, {} as never)).toEqual({ kind: 'blocked', reason: SESSION_ONLY_REASON });
  });

  it('without session-only the save verb is decided as before', () => {
    expect(decideSaveVerb({ lineage: 'planner', open: false, transient: false }, null)).toMatchObject({ verb: 'blocked', reason: 'Nothing is open.' });
  });

  it('the download fallback of a refused save hands out nothing', async () => {
    setManifestSessionOnly({ app: { sessionOnly: true } });
    expect(await downloadAssetGlbOrAsk({} as RVViewer, {} as never, 'Cell')).toBe(false);
    expect(h.download).not.toHaveBeenCalled();
  });

  it('the document card sees Save blocked and no save-as, save-into or download verb', async () => {
    setManifestSessionOnly({ app: { sessionOnly: true } });
    const published = view();
    setActiveDocumentView(published);
    const resolved = resolveActiveDocumentView(null)!;
    expect(resolved.saveVerb).toBe('blocked');
    expect(resolved.saveReason).toBe(SESSION_ONLY_REASON);
    expect(resolved.actions.menu?.map(entry => entry.id)).toEqual(['rename', 'discard']);
    expect(await resolved.actions.save()).toEqual({ status: 'blocked', reason: SESSION_ONLY_REASON });
    expect(published.actions.save).not.toHaveBeenCalled();
  });

  it('the card is untouched on a page that is not session-only', () => {
    setActiveDocumentView(view());
    const resolved = resolveActiveDocumentView(null)!;
    expect(resolved.saveVerb).toBe('save');
    expect(resolved.actions.menu).toHaveLength(5);
  });
});
