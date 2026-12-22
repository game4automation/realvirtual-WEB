// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVWebOperatorPanel, WEB_OPERATOR_PANEL_TYPE, WEB_OPERATOR_PANEL_PROBLEM } from '../src/core/engine/rv-web-operator-panel';
import { WebOperatorPanelLoader } from '../src/core/engine/rv-web-operator-panel-loader';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { useDesktopViewport } from './helpers/compact-viewport';
// The start layout opens no windows on a compact viewport; the browser iframe is phone-sized.
useDesktopViewport();

const loaders: WebOperatorPanelLoader[] = [];
afterEach(() => {
  for (const loader of loaders.splice(0)) loader.dispose();
  clearAllProblems();
});

function fixture(loadHost?: () => Promise<typeof import('../src/core/engine/rv-web-operator-panel-host')>) {
  let registry = new NodeRegistry();
  const store = new SignalStore();
  store.register('Start', 'Model/Start', false);
  const loader = new WebOperatorPanelLoader({ get registry() { return registry; }, signalStore: store }, loadHost);
  loaders.push(loader);
  const add = (title: string, config?: string): RVWebOperatorPanel => {
    const node = new Object3D();
    node.name = title;
    const component = new RVWebOperatorPanel(node);
    component.Title = title;
    component.Config = config ?? JSON.stringify({
      version: 1, id: title, title, selectors: [], estops: [], stackLight: [], status: [],
      buttons: [{ label: 'Start', signal: 'Start', capColor: 'green', row: 1, col: 1 }],
    });
    registry.registerNode(title, node);
    registry.register(WEB_OPERATOR_PANEL_TYPE, title, component);
    component.init();
    return component;
  };
  return { loader, store, add, replaceRegistry() { registry = new NodeRegistry(); } };
}

describe('operator panel lazy loader lifecycle', () => {
  it('starts empty and publishes the first usable panel after its runtime loads', async () => {
    const { loader, store, add } = fixture();
    loader.reset();
    await loader.whenReady();
    expect(loader.entries).toEqual([]);
    add('Station');
    loader.reset();
    expect(loader.entries).toEqual([]);
    await loader.whenReady();
    expect(loader.entries.map((e) => [e.title, e.errors])).toEqual([['Station', []]]);
    loader.entries[0].controller.write('Start', true);
    expect(store.getBool('Start')).toBe(true);
  });

  it('publishes invalid-config Problems after the import, with the same parse error', async () => {
    const { loader, add } = fixture();
    add('Broken', '{');
    loader.rescan();
    expect(getProblems().filter((p) => p.code === WEB_OPERATOR_PANEL_PROBLEM)).toEqual([]);
    await loader.whenReady();
    expect(loader.entries[0].errors[0]).toMatch(/Config is not valid JSON/);
    expect(getProblems().filter((p) => p.code === WEB_OPERATOR_PANEL_PROBLEM)).toHaveLength(1);
    loader.clear();
    expect(getProblems().filter((p) => p.code === WEB_OPERATOR_PANEL_PROBLEM)).toEqual([]);
  });

  it.each(['clear', 'dispose'] as const)('%s during import does not resurrect entries or Problems', async (operation) => {
    const { loader, add } = fixture();
    add('Gone', '{');
    loader.rescan();
    const pending = loader.whenReady();
    loader[operation]();
    await pending;
    expect(loader.entries).toEqual([]);
    expect(getProblems().filter((p) => p.code === WEB_OPERATOR_PANEL_PROBLEM)).toEqual([]);
  });

  it('uses the current model and latest edit when the import completes', async () => {
    const { loader, add, replaceRegistry } = fixture();
    add('Old');
    loader.rescan();
    loader.clear();
    replaceRegistry();
    const current = add('New');
    loader.reset();
    current.Title = 'Edited';
    current.reapplyConfig();
    await loader.whenReady();
    expect(loader.entries.map((e) => e.title)).toEqual(['Edited']);
    current.dispose();
    await Promise.resolve();
    expect(loader.entries).toEqual([]);
  });
});


it('applies an operator entry after the real loader completes a delayed host import', async () => {
  const { deferred, applyFixture } = await import('./helpers/start-layout-apply-fixture');
  const { applyWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-apply');
  const gate = deferred();
  const { loader, add } = fixture(async () => { await gate.promise; return import('../src/core/engine/rv-web-operator-panel-host'); });
  add('Delayed');
  const f = applyFixture({ Panels: [{ Kind: 'operator-panel', Open: true, X: 120, Y: 140 }] });
  const pending = applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
  await Promise.resolve(); await Promise.resolve();
  expect(loader.entries).toHaveLength(0);
  expect(f.calls.some(c => c.id === 'ui.panel')).toBe(false);
  gate.resolve();
  expect((await pending).skipped).toEqual([]);
  expect(f.calls.find(c => c.id === 'ui.panel')?.args.panelId).toBe('Delayed');
  expect(f.calls.some(c => c.id === 'ui.panel.open')).toBe(true);
});


it('reports a readiness timeout instead of hanging on an on-demand host', async () => {
  const { registerPanelHostReadiness } = await import('../src/core/hmi/panel-registry');
  const { applyFixture } = await import('./helpers/start-layout-apply-fixture');
  const { applyWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-apply');
  const off = registerPanelHostReadiness('never-ready', () => new Promise(() => {}));
  vi.useFakeTimers();
  try {
    const f = applyFixture({ Panels: [{ Kind: 'never-ready', Open: true }] });
    const pending = applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    await vi.advanceTimersByTimeAsync(5001);
    expect((await pending).skipped).toEqual([{ what: 'Panels[0] (never-ready)', reason: 'Panel host readiness timed out' }]);
    expect(f.calls.some(c => c.id === 'ui.panel')).toBe(false);
  } finally { off(); vi.useRealTimers(); }
});
