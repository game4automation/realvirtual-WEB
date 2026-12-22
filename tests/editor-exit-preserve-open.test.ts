// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Release fix 6.11.0 (overnight test 10./11.12.): leaving the editor re-opens the document that
 * was on screen. That re-open is no new logical document, so a mode switch requested meanwhile
 * (editor -> planner -> des in quick succession) must survive it. A real new document still
 * releases a pending entry (ModeManager.beginDocument, documents-projects).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';
import { runDocumentOpen, type DocumentOpenContext } from '../src/core/engine/rv-document-open';
import { installReceiverDocumentOpen } from '../src/boot/boot-start-model';

function world() {
  const host: ModeHost = {
    viewer: {} as ModeHost['viewer'],
    pluginsForMode: vi.fn(() => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] })),
    enablePlugin: vi.fn(), disablePlugin: vi.fn(), callPlugin: vi.fn(), setContext: vi.fn(), emit: vi.fn(),
  };
  const modes = new ModeManager(host).register({ id: 'hmi', label: 'HMI' }).register({ id: 'planner', label: 'Planner' }).register({ id: 'des', label: 'DES' });
  let openId = 1;
  modes.beginDocument(openId);
  const track = <T,>(load: (c: DocumentOpenContext) => Promise<T>, opts?: { preserveDocumentOpen?: boolean; openContext?: DocumentOpenContext }) => runDocumentOpen({
    context: opts?.openContext, preserve: opts?.preserveDocumentOpen,
    begin: () => { openId++; modes.beginDocument(openId); return openId; },
    current: () => openId, load, complete: () => {},
  });
  // The restore's load takes a while (a real GLB reload).
  let finishLoad!: () => void;
  const store = { openDocument: vi.fn(async (_id: string, _opts?: { preserveDocumentOpen?: boolean }) => { await new Promise<void>((r) => { finishLoad = r; }); }) };
  const projectStore = () => ({ getRemoteBackend: () => null, getRootBackend: () => null, getBackend: () => null }) as never;
  installReceiverDocumentOpen(store as never, track as never, { hostedDeploy: false } as never, projectStore, 'http://localhost/');
  let answerDes!: (ok: boolean) => void;
  modes.registerEnterGuard('des', () => new Promise<boolean>((r) => { answerDes = r; }));
  modes.setMode('planner');
  return { modes, store, finish: () => finishLoad(), answerDes: (ok: boolean) => answerDes(ok) };
}

beforeEach(() => localStorage.removeItem('rv-active-mode'));

describe('editor exit re-open keeps a pending mode switch (release fix 6.11.0)', () => {
  it('editor -> planner -> des in quick succession ends in des while the same document re-opens', async () => {
    const w = world();
    const des = w.modes.setModeAsync('des');
    const reopen = w.store.openDocument('doc_a', { preserveDocumentOpen: true });
    await Promise.resolve();
    w.answerDes(true);
    expect(await des).toBe(true);
    expect(w.modes.activeMode).toBe('des');
    w.finish(); await reopen;
    expect(w.modes.activeMode).toBe('des');
  });

  it('a slower re-open (switch committed after the load finished) still ends in des', async () => {
    const w = world();
    const des = w.modes.setModeAsync('des');
    const reopen = w.store.openDocument('doc_a', { preserveDocumentOpen: true });
    await Promise.resolve();
    w.finish(); await reopen;
    w.answerDes(true);
    expect(await des).toBe(true);
    expect(w.modes.activeMode).toBe('des');
  });

  it('a real new document still releases the pending entry (documents-projects)', async () => {
    const w = world();
    const des = w.modes.setModeAsync('des');
    const other = w.store.openDocument('doc_b', {});
    await Promise.resolve();
    w.answerDes(true);
    expect(await des).toBe(false);
    expect(w.modes.activeMode).toBe('planner');
    w.finish(); await other;
  });
});
