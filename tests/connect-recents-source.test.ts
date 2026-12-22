// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 rework 1, M5 — recents carry the source of a folder project.
 *
 * A browser folder and a CONNECT folder may share a project id and document ids. The ring stores
 * the source (optional field; an old entry without one is a browser-folder entry, rework 2),
 * dedupes on it, every mutation stays in its source, and the open chain routes a CONNECT recent
 * through the CONNECT open and a browser recent through the browser path — in both directions,
 * while the other twin is open.
 */

import { describe, expect, it } from 'vitest';
import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';
import { openRecentEntry, type OpenRecentDeps } from '../src/core/hmi/projects/open-recent-entry';
import {
  parseRecents,
  pushRecent,
  removeRecent,
  removeRecentsOfProject,
  retagDocumentPath,
  retagHeadMode,
  serialiseRecents,
  type RecentDocumentEntry,
} from '../src/core/project/rv-project-recents';

function entry(over: Partial<RecentDocumentEntry> = {}): RecentDocumentEntry {
  return {
    projectId: 'prj_same', backend: 'folder', documentId: 'doc_a', documentName: 'A',
    documentPath: 'a.glb', projectName: 'Same', openedAt: '2026-11-25T10:00:00.000Z', ...over,
  };
}

describe('recent entries with a source (M5)', () => {
  it('round-trips the source; an entry without one reads exactly as before', () => {
    const items = [entry({ sourceKey: 'connect:lpf_1' }), entry({ documentId: 'doc_b' })];
    const back = parseRecents(serialiseRecents(items));
    expect(back[0].sourceKey).toBe('connect:lpf_1');
    expect(back[1]).not.toHaveProperty('sourceKey');
    // A malformed source is dropped, the entry stays.
    const odd = parseRecents(serialiseRecents([{ ...entry(), sourceKey: 'weird' }]));
    expect(odd[0]).not.toHaveProperty('sourceKey');
  });

  it('the same ids from a browser folder and from CONNECT are two entries; the same source dedupes', () => {
    let items = pushRecent([], entry({ sourceKey: 'handle:prj_same' }));
    items = pushRecent(items, entry({ sourceKey: 'connect:lpf_1' }));
    expect(items).toHaveLength(2);
    items = pushRecent(items, entry({ sourceKey: 'connect:lpf_1', openedAt: '2026-11-25T11:00:00.000Z' }));
    expect(items).toHaveLength(2);
    expect(items[0].sourceKey).toBe('connect:lpf_1');
    // An old entry without a source counts as the browser one.
    expect(pushRecent([entry()], entry({ sourceKey: 'handle:prj_same' }))).toHaveLength(1);
  });
});

describe('every mutation stays in its source (rework 2)', () => {
  const twins = () => [
    entry({ sourceKey: 'connect:lpf_1', documentPath: 'c.glb' }),
    entry({ documentPath: 'b.glb' }),   // legacy: a browser-folder entry
  ];

  it('a rename in the CONNECT project retags only the CONNECT entry; a browser rename only the browser one', () => {
    const c = retagDocumentPath(twins(), 'prj_same', 'doc_a', 'renamed.glb', 'connect:lpf_1');
    expect(c.map(e => e.documentPath)).toEqual(['renamed.glb', 'b.glb']);
    const b = retagDocumentPath(twins(), 'prj_same', 'doc_a', 'renamed.glb', 'handle:prj_same');
    expect(b.map(e => e.documentPath)).toEqual(['c.glb', 'renamed.glb']);
  });

  it('removing one entry or one project leaves the same-id twin of the other source', () => {
    expect(removeRecent(twins(), 'prj_same', 'doc_a', 'connect:lpf_1').map(e => e.sourceKey)).toEqual([undefined]);
    expect(removeRecent(twins(), 'prj_same', 'doc_a', null).map(e => e.sourceKey)).toEqual(['connect:lpf_1']);
    expect(removeRecentsOfProject(twins(), 'prj_same', null).map(e => e.sourceKey)).toEqual(['connect:lpf_1']);
  });

  it('the head-mode retag of the browser twin does not touch the CONNECT head', () => {
    const items = retagHeadMode(twins(), 'prj_same', 'doc_a', 'planner', null);
    expect(items[0].mode).toBeUndefined();
    expect(retagHeadMode(twins(), 'prj_same', 'doc_a', 'planner', 'connect:lpf_1')[0].mode).toBe('planner');
  });
});

function chain(current: { id: string; backend: 'folder'; sourceKey: string | null }) {
  const calls: string[] = [];
  const modes = new ModeManager({
    viewer: {} as never,
    pluginsForMode: () => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] }),
    enablePlugin: () => {}, disablePlugin: () => {}, callPlugin: () => {}, setContext: () => {}, emit: () => {},
  } as unknown as ModeHost);
  modes.register({ id: 'viewer', label: 'Viewer', order: 1 });
  const state = { current };
  const deps: OpenRecentDeps = {
    modes,
    currentProject: () => state.current,
    isLinked: () => true,
    resolveLinkedOpen: async () => ({ kind: 'ready', dir: {} as FileSystemDirectoryHandle }),
    store: {
      openBundledProject: async () => false,
      openWorkspaceProject: async () => false,
      openRecentProject: async () => { calls.push('openRecentProject'); return true; },
      openProjectFolder: async () => {
        calls.push('openProjectFolder(browser)');
        state.current = { id: 'prj_same', backend: 'folder', sourceKey: null };
        return true;
      },
      openConnectFolder: async (id: string) => {
        calls.push(`openConnectFolder:${id}`);
        state.current = { id: 'prj_same', backend: 'folder', sourceKey: `connect:${id}` };
        return true;
      },
    },
    isDemoProject: () => false,
    documents: () => [{ id: 'doc_a' }],
    openDocument: async (id) => { calls.push(`openDocument:${id}`); },
    forgetRecent: () => {},
    notify: () => {},
  };
  return { deps, calls };
}

describe('the open chain routes by source (M5)', () => {
  it('a CONNECT recent while the browser twin is open opens through CONNECT', async () => {
    const { deps, calls } = chain({ id: 'prj_same', backend: 'folder', sourceKey: null });
    expect(await openRecentEntry(entry({ sourceKey: 'connect:lpf_1' }), deps)).toBe('opened');
    expect(calls).toEqual(['openConnectFolder:lpf_1', 'openDocument:doc_a']);
  });

  it('without a ready CONNECT row, a browser recent opens the browser folder', async () => {
    const { deps, calls } = chain({ id: 'prj_same', backend: 'folder', sourceKey: 'connect:lpf_1' });
    expect(await openRecentEntry(entry({ sourceKey: 'handle:prj_same' }), deps)).toBe('opened');
    expect(calls).toEqual(['openProjectFolder(browser)', 'openDocument:doc_a']);
  });

  it('a recent of the source that is open opens in place', async () => {
    const { deps, calls } = chain({ id: 'prj_same', backend: 'folder', sourceKey: 'connect:lpf_1' });
    await openRecentEntry(entry({ sourceKey: 'connect:lpf_1' }), deps);
    expect(calls).toEqual(['openDocument:doc_a']);
  });

  it('without a ready CONNECT row, an old recent without a source opens the browser folder', async () => {
    const { deps, calls } = chain({ id: 'prj_same', backend: 'folder', sourceKey: 'connect:lpf_1' });
    await openRecentEntry(entry(), deps);
    expect(calls).toEqual(['openProjectFolder(browser)', 'openDocument:doc_a']);
  });

  it('an old recent without a source opens in place in the open browser twin', async () => {
    const { deps, calls } = chain({ id: 'prj_same', backend: 'folder', sourceKey: null });
    await openRecentEntry(entry(), deps);
    expect(calls).toEqual(['openDocument:doc_a']);
  });
});
