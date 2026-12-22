// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { dismissSceneSyncNotice } from '../src/core/hmi/scene/rv-scene-sync-dismiss';
import * as sync from '../src/core/hmi/scene/rv-scene-live-sync';

afterEach(() => {
  sync.closeSceneSyncChannel();
  sync.clearSceneSyncNotices();
  vi.unstubAllGlobals();
});

function replay() {
  const events: sync.SceneSyncEvent[] = [];
  sync.onSceneSyncEvent(e => events.push(e))();
  const notices: sync.SceneSyncNotice[] = [];
  sync.onSceneSyncNotice(n => notices.push(n))();
  expect(events.map(e => e.id)).toEqual(notices.map(sync.sceneSyncNoticeId));
  return events.map(e => e.id);
}

const foreign = (draftStamp: string) => sync.reportForeignEditorDraft({
  projectId: 'p', rootDocumentId: 'd', name: 'Cell', draftStamp,
  base: { kind: 'document', documentId: 'd', name: 'Cell', path: 'Cell.glb' },
});
const cases: [string, () => void, () => void][] = [
  ['conflict', () => sync.reportSceneConflict('Cell', null, 'p/d'), () => sync.reportSceneConflict('Cell', null, 'p/b')],
  ['moved', () => sync.reportSceneMovedToDocument('Cell', 'p/d'), () => sync.reportSceneMovedToDocument('Cell', 'q/d')],
  ['reason', () => sync.reportAutosaveError('d', 'full', 'p'), () => sync.reportAutosaveError('d', 'denied', 'p')],
  ['scope', () => sync.reportAutosaveError('d', 'full', 'p'), () => sync.reportAutosaveError('d', 'full', 'q')],
  ['stale', () => sync.reportStaleDraft('d', 'A', 'older-file', 'p', '1'), () => sync.reportStaleDraft('d', 'A', 'older-file', 'p', '2')],
  ['restored', () => sync.reportDraftRestored('d', 'A', 'p', '1'), () => sync.reportDraftRestored('d', 'A', 'p', '2')],
  ['foreign', () => foreign('1'), () => foreign('2')],
  ['count', () => sync.reportOrphanedBindings('m', ['a']), () => sync.reportOrphanedBindings('m', ['a', 'b'])],
  ['paths', () => sync.reportOrphanedBindings('m', ['a']), () => sync.reportOrphanedBindings('m', ['b'])],
  ['repair', () => sync.reportOrphanedBindings('m', ['a']), () => sync.reportOrphanedBindings('m', ['a'], 1)],
];

it.each(cases)('%s stays dismissed across subscriptions until state changes', (_, report, change) => {
  const a = vi.fn(), b = vi.fn(), c = vi.fn();
  const off = [sync.onSceneSyncEvent(a), sync.onSceneSyncEvent(b), sync.onSceneSyncNotice(c)];
  try {
    report();
    const [id] = replay();
    dismissSceneSyncNotice(id);
    report();
    for (const listener of [a, b]) {
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenLastCalledWith({ type: 'clear', id });
    }
    expect(c).toHaveBeenCalledTimes(1);
    expect(replay()).toEqual([]);
    change();
    expect(replay()).toHaveLength(1);
    expect(c).toHaveBeenCalledTimes(2);
  } finally { off.forEach(stop => stop()); }
});

it('ignores changing copy and forgets both individual and global clears', () => {
  const report = (time: number) => sync.reportSceneConflict('Cell', 'Refused at ' + time, 'p/d');
  report(1);
  for (const clear of [sync.clearSceneSyncNotice, sync.clearSceneSyncNotices]) {
    dismissSceneSyncNotice('conflict');
    report(2);
    expect(replay()).toEqual([]);
    clear('conflict');
    report(3);
    expect(replay()).toEqual(['conflict']);
  }
});

it('another peer reopens the hint even when the slot is unchanged', () => {
  let receive!: (e: { data: { tab: string; slot: string } }) => void;
  vi.stubGlobal('BroadcastChannel', class {
    set onmessage(handler: typeof receive) { receive = handler; }
    postMessage() {}
    close() {}
  });
  sync.announceSceneWrite('d', '1');
  const write = (tab: string) => receive({ data: { slot: 'd', tab } });
  write('a');
  dismissSceneSyncNotice('other-tab:d');
  write('a');
  expect(replay()).toEqual([]);
  write('b');
  expect(replay()).toEqual(['other-tab:d']);
});

it('keeps the newer report visible when the rendered notice is dismissed late', () => {
  sync.reportAutosaveError('d', 'first');
  const seen: sync.SceneSyncNotice[] = [];
  sync.onSceneSyncNotice(n => seen.push(n))();
  sync.reportAutosaveError('d', 'second');
  const events = vi.fn();
  const off = sync.onSceneSyncEvent(events);
  dismissSceneSyncNotice('autosave-error:d', seen[0]);
  off();
  expect(events).toHaveBeenCalledTimes(1);
  expect(replay()).toEqual(['autosave-error:d']);
});
