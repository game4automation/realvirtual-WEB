// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDesktopViewport } from './helpers/compact-viewport';

useDesktopViewport();

type Store = typeof import('../src/core/hmi/problems-store');
const CLOSED_KEY = 'rv-problems-panel-closed';
const report = (store: Store, id = 'p1') =>
  store.reportProblem({ id, severity: 'warning', code: 'test', title: id, detail: 'd' });

// Browser test files run in parallel on one origin and share localStorage; this file keeps its
// storage private so neither side sees the other's writes.
const mem = new Map<string, string>();
function useMemoryStorage(): void {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation((k: string) => mem.get(k) ?? null);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation((k: string, v: string) => { mem.set(k, String(v)); });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation((k: string) => { mem.delete(k); });
}
beforeAll(useMemoryStorage);
afterAll(() => { vi.restoreAllMocks(); });

// Fresh modules simulate another viewer loading with the same localStorage.
async function load(beforePanel?: (store: Store) => void) {
  vi.resetModules();
  const store = await import('../src/core/hmi/problems-store');
  beforePanel?.(store);
  const panel = await import('../src/core/hmi/ProblemsPanel');
  return { store, panel, readOpen: panel.getProblemsPanelOpenForTests };
}

describe('Problems panel user-close preference', () => {
  let m: Awaited<ReturnType<typeof load>>;

  beforeEach(async () => {
    mem.clear();
    m = await load(store => { store.clearAllProblems(); store.setProblemsPanelClosedByUser(false); });
  });

  it('stays closed on new problems while the badge source keeps growing', () => {
    report(m.store);
    expect(m.readOpen()).toBe(true);
    m.panel.setProblemsPanelOpen(false);
    expect(localStorage.getItem(CLOSED_KEY)).toBe('1');
    expect(m.store.getProblems()).toHaveLength(1);
    report(m.store, 'p2');
    expect(m.readOpen()).toBe(false);
    expect(m.store.getProblems()).toHaveLength(2);
    expect(m.panel.hasNews()).toBe(true);
  });

  it('stays closed after reload or a new tab, including never-acknowledged problems at load', async () => {
    report(m.store);
    m.panel.setProblemsPanelOpen(false);
    m = await load(store => report(store, 'never-acknowledged'));
    expect(m.panel.hasNews()).toBe(true);
    expect(m.readOpen()).toBe(false);
    const before = m.store.getProblems().length;
    report(m.store, 'after-load');
    expect(m.readOpen()).toBe(false);
    expect(m.store.getProblems()).toHaveLength(before + 1);
  });

  it('a user toggle clears the preference and restores opening on news after reload', async () => {
    report(m.store);
    m.panel.setProblemsPanelOpen(false);
    m.panel.toggleProblemsPanel();
    expect(m.readOpen()).toBe(true);
    expect(m.store.isProblemsPanelClosedByUser()).toBe(false);
    expect(localStorage.getItem(CLOSED_KEY)).not.toBe('1');
    report(m.store, 'p2');
    expect(m.readOpen()).toBe(true);

    // The ack path closes without creating a new user-close preference.
    m.panel.setProblemsPanelOpen(false, false);
    m = await load();
    expect(localStorage.getItem(CLOSED_KEY)).not.toBe('1');
    expect(m.readOpen()).toBe(false);
    report(m.store, 'first-after-reload');
    expect(m.readOpen()).toBe(true);
  });

  it('a problems.ack-style close permits new problems to reopen the panel', () => {
    report(m.store);
    m.panel.setProblemsPanelOpen(false, false);
    expect(m.readOpen()).toBe(false);
    expect(localStorage.getItem(CLOSED_KEY)).not.toBe('1');
    expect(m.store.isProblemsPanelClosedByUser()).toBe(false);
    report(m.store, 'never-acknowledged-after-ack'); // acknowledgements may outlive resetModules
    expect(m.readOpen()).toBe(true);
  });

  it('a command open preserves an existing user-close preference', () => {
    report(m.store);
    m.panel.setProblemsPanelOpen(false);
    m.panel.showProblems({ remember: false });
    expect(m.readOpen()).toBe(true);
    expect(localStorage.getItem(CLOSED_KEY)).toBe('1');
    expect(m.store.isProblemsPanelClosedByUser()).toBe(true);
    m.panel.setProblemsPanelOpen(false, false);
    report(m.store, 'p2');
    expect(m.readOpen()).toBe(false);
  });

  it('writes and clears the per-viewer preference', async () => {
    m.store.setProblemsPanelClosedByUser(true);
    expect(localStorage.getItem(CLOSED_KEY)).toBe('1');
    expect(m.store.isProblemsPanelClosedByUser()).toBe(true);
    m = await load();
    expect(m.store.isProblemsPanelClosedByUser()).toBe(true);
    m.store.setProblemsPanelClosedByUser(false);
    expect(localStorage.getItem(CLOSED_KEY)).not.toBe('1');
    expect(m.store.isProblemsPanelClosedByUser()).toBe(false);
  });

  it('keeps an in-memory preference when storage throws and defaults to false on a fresh read', async () => {
    for (const method of ['getItem', 'setItem', 'removeItem'] as const)
      vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error('blocked'); });
    try {
      expect(() => m.store.setProblemsPanelClosedByUser(true)).not.toThrow();
      expect(() => m.store.isProblemsPanelClosedByUser()).not.toThrow();
      expect(m.store.isProblemsPanelClosedByUser()).toBe(true);
      expect(() => m.store.setProblemsPanelClosedByUser(false)).not.toThrow();
      expect(m.store.isProblemsPanelClosedByUser()).toBe(false);
      vi.resetModules();
      const store = await import('../src/core/hmi/problems-store');
      expect(() => store.isProblemsPanelClosedByUser()).not.toThrow();
      expect(store.isProblemsPanelClosedByUser()).toBe(false);
    } finally { useMemoryStorage(); }
  });

  it('silently skips a start-layout Problems open after the user closed it', async () => {
    const { applyWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-apply');
    const { applyFixture } = await import('./helpers/start-layout-apply-fixture');
    const f = applyFixture({ Panels: [{ Kind: 'problems', Open: true, X: 0, Y: 0, W: 300, H: 200 }] });
    m.store.setProblemsPanelClosedByUser(true);
    const result = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(f.calls.map(call => call.id)).not.toContain('ui.panel.open');
    expect(result.skipped).toEqual([{ what: 'Panels[0] (problems)', reason: 'closed by the user' }]);
    expect(m.store.getProblems().some(problem => problem.code === 'start-layout-skipped')).toBe(false);
    expect(localStorage.getItem(CLOSED_KEY)).toBe('1');
  });
});
