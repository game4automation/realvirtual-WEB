// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect, beforeEach, vi } from 'vitest';

// The open state lives at module level, so every test gets fresh modules.
async function load() {
  vi.resetModules();
  const store = await import('../src/core/hmi/problems-store');
  store.setProblemsPanelClosedByUser(false); // browser test files share localStorage
  const panel = await import('../src/core/hmi/ProblemsPanel');
  return { store, panel, readOpen: panel.getProblemsPanelOpenForTests };
}

const report = (store: typeof import('../src/core/hmi/problems-store'), id = 'p1', title = 't') =>
  store.reportProblem({ id, severity: 'warning', code: 'test', title, detail: 'd' });

// Non-remembering closes model problems.ack so these cases isolate acknowledgement/news logic.
describe('ProblemsPanel — acknowledged entries open again only on news', () => {
  beforeEach(() => {
    localStorage.removeItem('rv-problems-acked');
    localStorage.removeItem('rv-problems-dismissed');
  });

  it('opens for a first problem', async () => {
    const { store, readOpen } = await load();
    report(store);
    expect(readOpen()).toBe(true);
  });

  it('never opens by itself for an info, even a transient one; a warning still opens it', async () => {
    const { store, panel, readOpen } = await load();
    // Browser mode keeps the module instance across load(): start from an empty list and a closed panel.
    store.clearAllProblems(); panel.setProblemsPanelOpen(false, false);
    expect(readOpen()).toBe(false);
    store.reportProblem({ id: 'i1', severity: 'info', code: 'test', title: 'Axes derived', detail: 'd' });
    store.reportProblem({ id: 'i2', severity: 'info', code: 'test', title: 'boot', detail: 'd' });
    store.clearProblem('i2');
    expect(readOpen()).toBe(false);
    expect(store.getProblems()).toHaveLength(1); // listed and counted
    expect(panel.hasNews()).toBe(true); // problems.ack semantics unchanged
    store.reportProblem({ id: 'e1', severity: 'error', code: 'test', title: 'broken', detail: 'd' });
    expect(readOpen()).toBe(true);
  });

  it('stays closed when the identical set is reported again (reload, flicker, other doc key)', async () => {
    const { store, panel, readOpen } = await load();
    store.setProblemsDocument('blob:1');
    report(store);
    panel.setProblemsPanelOpen(false);

    store.clearAllProblems();
    store.setProblemsDocument('blob:2'); // same model, fresh url
    report(store);
    expect(readOpen()).toBe(false);

    store.clearProblem('p1'); // flicker out and back in
    report(store);
    expect(readOpen()).toBe(false);
  });

  it('opens again when a new problem appears', async () => {
    const { store, panel, readOpen } = await load();
    report(store, 'p1');
    panel.setProblemsPanelOpen(false, false);
    report(store, 'p2');
    expect(readOpen()).toBe(true);
  });

  it('opens again when an acknowledged problem changes its headline', async () => {
    const { store, panel, readOpen } = await load();
    report(store, 'p1', 'not found');
    panel.setProblemsPanelOpen(false, false);
    report(store, 'p1', 'could not be loaded');
    expect(readOpen()).toBe(true);
  });

  it('plan-628 8.11g: a quiet entry is never news (listed, panel stays closed); an error is', async () => {
    const { store, panel, readOpen } = await load();
    panel.setProblemsPanelOpen(false, false); // ack path, without remembering a user close
    const u = `${Date.now()}-${Math.random().toString(36).slice(2)}`; // never acknowledged before
    store.reportProblem({ id: `path-network:path-open-end:A${u}`, severity: 'info', code: 'path-open-end', title: 'open', detail: 'd', quiet: true });
    store.reportProblem({ id: `path-network:path-radius-too-tight:A${u}:0`, severity: 'warning', code: 'path-radius-too-tight', title: 'tight', detail: 'd', quiet: true });
    expect(store.getProblems().filter((p) => p.id.endsWith(u) || p.id.endsWith(`${u}:0`))).toHaveLength(2);
    expect(readOpen()).toBe(false);
    // An error from the same publisher is reported loud → news, the panel opens.
    store.reportProblem({ id: `path-network:path-kink:A${u}>B`, severity: 'error', code: 'path-kink', title: 'kink', detail: 'd' });
    expect(readOpen()).toBe(true);
  });

  it('does not open when a problem merely goes away', async () => {
    const { store, panel, readOpen } = await load();
    report(store, 'p1');
    report(store, 'p2');
    panel.setProblemsPanelOpen(false);
    store.clearProblem('p2');
    expect(readOpen()).toBe(false);
  });

  it('survives a page reload; the user can always open it', async () => {
    let m = await load();
    report(m.store);
    m.panel.setProblemsPanelOpen(false, false);

    m = await load(); // fresh modules = page reload
    report(m.store);
    expect(m.readOpen()).toBe(false);

    m.panel.toggleProblemsPanel(); // user opens it
    expect(m.readOpen()).toBe(true);
  });
});
