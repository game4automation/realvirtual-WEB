// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// ?entry=usecase (a visitor from the website): no window opens by itself, problems are still collected.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import MAIN_SOURCE from '../src/main.ts?raw';
import CONNECT_PLUGIN_SOURCE from '../src/plugins/connect-plugin.tsx?raw';
import { useDesktopViewport } from './helpers/compact-viewport';

useDesktopViewport();

type Store = typeof import('../src/core/hmi/problems-store');
const report = (store: Store, id = 'p1') =>
  store.reportProblem({ id, severity: 'warning', code: 'test', title: id, detail: 'd' });

const mem = new Map<string, string>();
beforeAll(() => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation((k: string) => mem.get(k) ?? null);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation((k: string, v: string) => { mem.set(k, String(v)); });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation((k: string) => { mem.delete(k); });
});
afterAll(() => { vi.restoreAllMocks(); });

const original = location.search;
function setSearch(search: string): void { history.replaceState(null, '', `${location.pathname}${search}`); }
afterEach(() => { setSearch(original); });

async function load(search: string, beforePanel?: (store: Store) => void) {
  setSearch(search);
  vi.resetModules();
  const store = await import('../src/core/hmi/problems-store');
  beforePanel?.(store);
  const panel = await import('../src/core/hmi/ProblemsPanel');
  return { store, panel, readOpen: panel.getProblemsPanelOpenForTests };
}

describe('entry=usecase keeps the scene free', () => {
  beforeEach(() => { mem.clear(); });

  it('collects problems but never opens the Problems window, not even for ones present at load', async () => {
    const m = await load('?entry=usecase', store => { store.clearAllProblems(); report(store, 'at-load'); });
    expect(m.readOpen()).toBe(false);
    report(m.store, 'later');
    expect(m.readOpen()).toBe(false);
    expect(m.store.getProblems().length).toBeGreaterThanOrEqual(2);
    expect(m.panel.hasNews()).toBe(true);
    expect(m.store.isProblemsPanelClosedByUser()).toBe(false); // no preference is written for the visitor
  });

  it('a user open still works and shows the collected problems', async () => {
    const m = await load('?entry=usecase', store => { store.clearAllProblems(); });
    report(m.store);
    m.panel.toggleProblemsPanel();
    expect(m.readOpen()).toBe(true);
  });

  it('without entry=usecase the window still opens on news', async () => {
    const m = await load('', store => { store.clearAllProblems(); });
    report(m.store);
    expect(m.readOpen()).toBe(true);
  });

  it('a start-layout Problems open is skipped on the use-case entry, not otherwise', async () => {
    const m = await load('?entry=usecase', store => { store.clearAllProblems(); });
    const { applyWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-apply');
    const { applyFixture } = await import('./helpers/start-layout-apply-fixture');
    const f = applyFixture({ Panels: [{ Kind: 'problems', Open: true, X: 0, Y: 0, W: 300, H: 200 }] });
    const result = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(f.calls.map(call => call.id)).not.toContain('ui.panel.open');
    expect(result.skipped).toEqual([{ what: 'Panels[0] (problems)', reason: 'use-case entry' }]);
    expect(m.store.getProblems().some(problem => problem.code === 'start-layout-skipped')).toBe(false);
  });

  it('without entry=usecase a start-layout Problems open still runs', async () => {
    await load('', store => { store.clearAllProblems(); });
    const { applyWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-apply');
    const { applyFixture } = await import('./helpers/start-layout-apply-fixture');
    const f = applyFixture({ Panels: [{ Kind: 'problems', Open: true, X: 0, Y: 0, W: 300, H: 200 }] });
    await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(f.calls.map(call => call.id)).toContain('ui.panel.open');
  });
});

describe('entry=usecase boot wiring (source guards)', () => {
  it('main.ts does not restore the persisted left panels on the use-case entry', () => {
    expect(MAIN_SOURCE).toMatch(/\} else if \(!isUseCaseEntry\(\)\) \{[^}]*viewer\.leftPanelManager\.restore\(\);/);
  });

  it('the CONNECT plugin never silently probes a local gateway from a hosted use-case entry', () => {
    expect(CONNECT_PLUGIN_SOURCE)
      .toMatch(/private mayProbe\(snap: ConnectSnapshot\): boolean \{[^]*?if \(isUseCaseEntry\(\) && !isLoopbackOrigin\(\)\) return false;/);
  });
});
