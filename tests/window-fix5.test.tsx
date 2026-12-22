// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 fix round 5 — window requests are never lost, targets are checked,
 * one expansion, one PDF request at a time, CONNECT leaves nothing behind.
 *
 *  - A / Codex N5: a cold close implementation plus a document change while it
 *    loads answers `stale`; the view re-dispatches once and the window closes.
 *    A refusal is shown, never swallowed. Same path for every shell.
 *  - N1: an addressless sensor trigger never closes another sensor's history.
 *  - N2: two JSON fields share the one expand window: the second closes the first.
 *  - N4: a stale AASX extraction never overwrites a newer document, and one that
 *    finishes after a close creates no object URL.
 *  - B2: a link's owned object URL that its toggle did not open is revoked.
 *  - B6: CONNECT deactivation closes its host and sub-windows, drops a pending intent.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import {
  closeWindow, createWindowFlag, registerFlagWindow, registerStoreWindow, requestWindow, WINDOW_REFUSED_TOAST_ID,
} from '../src/core/hmi/register-window';
import { registerCoreWindows } from '../src/core/hmi/core-window-openers';
import type { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import {
  closeProjectsDashboard, getProjectsDashboardSnapshot, openProjectsDashboard,
} from '../src/core/hmi/projects/projects-dashboard-store';
import { getInstructions, _resetStoreForTests } from '../src/core/hmi/instruction-store';
import { __resetSensorHistoryStore, sensorHistoryStore } from '../src/core/hmi/sensor-history-store';
import { expandedJsonField, offerJsonExpandSlot } from '../src/core/hmi/json-editor/json-editor-window';
import type { RVViewer } from '../src/core/rv-viewer';
import { useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { LeftPanel } from '../src/core/hmi/LeftPanel';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { usePluginSettingsSections } from '../src/core/hmi/PluginSettingsTabs';
import { RecentDocumentsPopover } from '../src/core/hmi/projects/RecentDocumentsPopover';
import { useActiveContexts } from '../src/core/hmi/ui-context-store';
import type { WindowFlag } from '../src/core/hmi/register-window';
import { preloadWindowCommandsForTests } from './helpers/window-commands';
import { createCoreViewer, resetModeStorage } from './helpers/core-toggle-viewer';

const aas = vi.hoisted(() => ({ pending: [] as Array<{ resolve(v: { blob: Blob }): void }> }));
vi.mock('../src/plugins/aas-link-parser', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/plugins/aas-link-parser')>(),
  extractAasEntryBlob: vi.fn(() => new Promise<{ blob: Blob }>((resolve) => { aas.pending.push({ resolve }); })),
}));

const releases: (() => void)[] = [];
beforeAll(async () => { await preloadWindowCommandsForTests(); });
beforeEach(() => { _resetStoreForTests(); });
afterEach(() => {
  for (const release of releases.splice(0)) release();
  closeProjectsDashboard();
  __resetSensorHistoryStore();
});

function coreViewer(extra: Record<string, unknown> = {}) {
  return { leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined, registry: null,
    documentOpenId: 1, currentModelRoot: null, ...extra } as unknown as RVViewer;
}
const pluginStub = {
  getSnapshot: () => ({ showInspector: false, selectedNodePath: null, selectedNode: null, settingsOpen: false }),
  getSelectedNode: () => null, clearSelection: () => {}, subscribe: () => () => {}, panelOpen: false,
} as unknown as RvExtrasEditorPlugin;

describe('A — a close request of the X is never silently lost (Codex N5)', () => {
  it('cold close implementation + document change while it loads: the X still closes the dashboard', async () => {
    const viewer = coreViewer();
    releases.push(registerCoreWindows(viewer, pluginStub));
    openProjectsDashboard();
    expect(getProjectsDashboardSnapshot().open).toBe(true);
    // Cold: the implementation must be loaded again on this dispatch.
    commandRegistry.invalidateImpl('ui.panel.close');
    const closing = closeWindow('projects', undefined, viewer); // what the dashboard's X runs
    (viewer as unknown as { documentOpenId: number }).documentOpenId = 2; // a project opens while the command loads
    const r = await closing;
    expect(r).toMatchObject({ ok: true });
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    expect(getInstructions().some(i => i.id === WINDOW_REFUSED_TOAST_ID)).toBe(false);
  });

  it('a refusal is shown, not swallowed — the same for the toggle and the X of any shell', async () => {
    const viewer = coreViewer();
    const flag = createWindowFlag();
    flag.set(true);
    releases.push(registerStoreWindow('fix5-locked', {
      kind: 'tool', title: 'Locked', shown: flag.get, subscribe: flag.subscribe,
      closeRefusal: () => 'This window stays open', open: () => flag.set(true), close: () => flag.set(false),
    }));
    const r = await requestWindow('close', 'fix5-locked', undefined, viewer);
    expect(r).toMatchObject({ ok: false, reason: 'This window stays open' });
    expect(flag.get()).toBe(true);
    expect(getInstructions().find(i => i.id === WINDOW_REFUSED_TOAST_ID)).toMatchObject({ text: 'This window stays open' });
  });

  it('a flag window opens and closes through the registry', async () => {
    const viewer = coreViewer();
    const flag = createWindowFlag();
    releases.push(registerFlagWindow('fix5-flag', 'tool', 'Flag', flag));
    expect(await requestWindow('toggle', 'fix5-flag', undefined, viewer)).toMatchObject({ ok: true, value: { open: true } });
    expect(flag.get()).toBe(true);
    expect(await requestWindow('toggle', 'fix5-flag', undefined, viewer)).toMatchObject({ ok: true, value: { open: false } });
    expect(flag.get()).toBe(false);
  });
});

describe('N1 — the sensor history needs its target before a toggle is derived', () => {
  it('an addressless trigger is refused and leaves another sensor\'s history open', async () => {
    const node = new Object3D(); node.name = 'S1';
    const viewer = coreViewer({
      registry: {
        getNode: (p: string) => (p === 'Line/S1' ? node : null),
        getAddressForNode: (n: Object3D) => (n === node ? 'occ#s1' : null),
        getPathForNode: (n: Object3D) => (n === node ? 'Line/S1' : null),
        resolveRefInOccurrence: (_o: string, ref: { address: string }) =>
          (ref.address === 'occ#s1' ? { status: 'resolved', node } : { status: 'unresolved' }),
      },
    });
    releases.push(registerCoreWindows(viewer, pluginStub));
    expect(await requestWindow('toggle', 'sensor-history', 'occ#s1', viewer)).toMatchObject({ ok: true, value: { open: true } });
    expect(sensorHistoryStore.getSnapshot().activeSensor?.path).toBe('Line/S1');
    const r = await requestWindow('toggle', 'sensor-history', undefined, viewer);
    expect(r).toMatchObject({ ok: false, kind: 'invalid-args', reason: 'Pass the address of a sensor as target' });
    expect(sensorHistoryStore.getSnapshot().activeSensor?.path).toBe('Line/S1');
    // A close without a target still closes (the X).
    expect(await requestWindow('close', 'sensor-history', undefined, viewer)).toMatchObject({ ok: true });
    expect(sensorHistoryStore.getSnapshot().activeSensor).toBeNull();
  });
});

describe('N2 — one JSON expansion at a time, keyed by the field identity', () => {
  // The slot shape changed in fix 7 (the opener holds the expanded identity; a
  // slot answers its refusal and commits) — the assertions are the same.
  const A = 'rv-json://node/a', B = 'rv-json://node/b';
  const expandedOf = () => ({ a: expandedJsonField() === A, b: expandedJsonField() === B });
  it('expanding a second field closes the first', async () => {
    const viewer = coreViewer();
    const commits: string[] = [];
    const slot = (id: string) => ({ expandRefusal: () => undefined, commit: () => { commits.push(id); } });
    releases.push(offerJsonExpandSlot(A, slot(A)), offerJsonExpandSlot(B, slot(B)));
    expect(await requestWindow('toggle', 'json-editor', A, viewer)).toMatchObject({ ok: true, value: { open: true } });
    expect(expandedOf()).toEqual({ a: true, b: false });
    expect(await requestWindow('toggle', 'json-editor', B, viewer)).toMatchObject({ ok: true, value: { open: true } });
    expect(expandedOf()).toEqual({ a: false, b: true });
    expect(commits).toEqual([A]); // the first was committed as its X would
    expect(panelOpeners.get('json-editor')!.isOpen!(A)).toBe(false);
    expect(panelOpeners.get('json-editor')!.isOpen!(B)).toBe(true);
    expect(await requestWindow('close', 'json-editor', undefined, viewer)).toMatchObject({ ok: true });
    expect(expandedOf()).toEqual({ a: false, b: false });
  });

  it('fix 7: a refused open (read-only field) leaves the expanded field open and uncommitted', async () => {
    const viewer = coreViewer();
    const commits: string[] = [];
    releases.push(
      offerJsonExpandSlot(A, { expandRefusal: () => undefined, commit: () => { commits.push(A); } }),
      offerJsonExpandSlot(B, { expandRefusal: () => 'The field is read-only', commit: () => { commits.push(B); } }),
    );
    expect(await requestWindow('open', 'json-editor', A, viewer)).toMatchObject({ ok: true });
    expect(await requestWindow('open', 'json-editor', B, viewer)).toMatchObject({ ok: false, reason: 'The field is read-only' });
    expect(expandedOf()).toEqual({ a: true, b: false });
    expect(commits).toEqual([]);
    expect(await requestWindow('close', 'json-editor', undefined, viewer)).toMatchObject({ ok: true });
  });

  it('fix 7: two requests before any render expand exactly one field', async () => {
    const viewer = coreViewer();
    releases.push(
      offerJsonExpandSlot(A, { expandRefusal: () => undefined, commit: () => {} }),
      offerJsonExpandSlot(B, { expandRefusal: () => undefined, commit: () => {} }),
    );
    const [ra, rb] = await Promise.all([
      requestWindow('open', 'json-editor', A, viewer), requestWindow('open', 'json-editor', B, viewer),
    ]);
    expect(ra).toMatchObject({ ok: true });
    expect(rb).toMatchObject({ ok: true });
    expect(expandedOf()).toEqual({ a: false, b: true });
    expect(await requestWindow('close', 'json-editor', undefined, viewer)).toMatchObject({ ok: true });
  });
});

describe('N4 / B2 — PDF requests have an identity; owned URLs never leak', () => {
  const created: string[] = [];
  const revoked: string[] = [];
  beforeEach(() => {
    created.length = 0; revoked.length = 0; aas.pending.length = 0;
    let n = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => { const u = `blob:aas-${++n}`; created.push(u); return u; });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => { revoked.push(u); });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('a stale AASX extraction does not overwrite the newer document; a late one after close creates no URL', async () => {
    const { closePdfViewer, getPdfViewerState, openPdfViewer } = await import('../src/core/hmi/pdf-viewer-store');
    openPdfViewer('A', { type: 'blob', aasId: 'urn:a', zipPath: 'aasx/a.pdf' });
    openPdfViewer('B', { type: 'url', url: '/docs/b.pdf' });
    aas.pending[0].resolve({ blob: new Blob(['a']) });
    await new Promise(r => setTimeout(r, 0));
    expect(getPdfViewerState()).toMatchObject({ open: true, title: 'B', url: '/docs/b.pdf', loading: false });
    expect(created).toEqual([]);

    openPdfViewer('C', { type: 'blob', aasId: 'urn:c', zipPath: 'aasx/c.pdf' });
    closePdfViewer();
    aas.pending[1].resolve({ blob: new Blob(['c']) });
    await new Promise(r => setTimeout(r, 0));
    expect(getPdfViewerState().open).toBe(false);
    expect(created).toEqual([]);
  });

  it('the same project document toggled again closes, and its fresh owned URL is revoked', async () => {
    const { closePdfViewer, getPdfViewerState, togglePdfDocument } = await import('../src/core/hmi/pdf-viewer-store');
    const viewer = coreViewer();
    try {
      togglePdfDocument('Manual', { type: 'url', url: 'blob:first' }, { ownsUrl: true, document: 'docs/manual.pdf' }, viewer);
      await vi.waitFor(() => expect(getPdfViewerState()).toMatchObject({ open: true, url: 'blob:first', target: 'docs/manual.pdf' }));
      togglePdfDocument('Manual', { type: 'url', url: 'blob:second' }, { ownsUrl: true, document: 'docs/manual.pdf' }, viewer);
      await vi.waitFor(() => expect(getPdfViewerState().open).toBe(false));
      expect(revoked).toEqual(expect.arrayContaining(['blob:first', 'blob:second']));
    } finally { closePdfViewer(); }
  });
});

describe('B6 — CONNECT deactivation leaves no window behind', () => {
  // Fix round 7 (Codex 10): the switch is the REAL plugin disable / enable of the
  // viewer's plugin host, the pending request is a real one (an open whose
  // command is still loading), and the toggle views' subscriptions are counted.
  // Fix round 12: real timers again even when the test body or dispose throws —
  // leaked fake timers stall every later `waitFor` in this file.
  afterEach(() => { vi.useRealTimers(); cleanup(); });
  /** The plugin-context API the real ConnectPlugin calls (plan-2346 added the live-attach gate). */
  const connectContext = {
    isModelLoadInProgress: () => false,
    setLiveAttachState: () => {},
    requestLiveAttach: async () => false,
  };
  it('closes the host and its open sub-windows, drops a pending intent and a pending open, unregisters the openers', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(new Response('[]', { status: 200 })));
    const { ConnectPlugin } = await import('../src/plugins/connect-plugin');
    const { getConnectSnapshot, _resetConnectStore } = await import('../src/core/hmi/connect-store');
    const { getConnectOptionsWindow, noteConnectOptionsIntent, takeConnectOptionsIntent } =
      await import('../src/core/hmi/connect-options-window-store');
    const { useWindowToggle } = await import('../src/core/hmi/register-window');
    _resetConnectStore();
    resetModeStorage();
    const { viewer, internals, modes } = createCoreViewer();
    const lpm = new LeftPanelManager();
    // Live subscriptions on the host slot manager (the openers hand it to every toggle view).
    let live = 0;
    const subscribe = lpm.subscribe;
    vi.spyOn(lpm, 'subscribe').mockImplementation((fn: () => void) => {
      const unsub = subscribe(fn);
      live++;
      let done = false;
      return () => { if (!done) { done = true; live--; } unsub(); };
    });
    Object.assign(internals, { listeners: new Map(), _pluginContext: { forPlugin: () => connectContext }, leftPanelManager: lpm });
    modes.setMode('hmi');
    const plugin = new ConnectPlugin();
    try {
      viewer.use(plugin);
      function LogToggle() { useWindowToggle('connect-log'); return null; }
      render(<LogToggle />);
      const withOpener = live;
      const run = (id: string, args: Record<string, unknown>) => commandRegistry.execute(id, args, { viewer, origin: 'mcp' });
      expect(await run('ui.panel.open', { panelId: 'connect-log' })).toMatchObject({ ok: true });
      expect(await run('ui.panel.open', { panelId: 'connect-options' })).toMatchObject({ ok: true });
      expect(lpm.isOpen('connect')).toBe(true);
      noteConnectOptionsIntent({ section: 'license' }); // a trigger that has not dispatched yet
      // A real pending open: the command implementation is still loading when the plugin goes.
      commandRegistry.invalidateImpl('ui.panel.open');
      const pendingOpen = run('ui.panel.open', { panelId: 'connect-browse', target: 'plc-a' });
      act(() => { viewer.setPluginUserEnabled(plugin.id, false); });
      expect(lpm.isOpen('connect')).toBe(false);
      expect(getConnectSnapshot().logOpen).toBe(false);
      expect(getConnectOptionsWindow().open).toBe(false);
      expect(takeConnectOptionsIntent()).toBeNull();
      for (const id of ['connect', 'connect-options', 'connect-log', 'connect-browse']) expect(panelOpeners.has(id)).toBe(false);
      expect(live, 'the toggle view let go of the released opener').toBeLessThan(withOpener);
      // The pending open completes into nothing.
      expect(await pendingOpen).toMatchObject({ ok: false });
      expect(lpm.isOpen('connect')).toBe(false);
      expect(getConnectSnapshot().activeInterfaceId).toBeNull();

      act(() => { viewer.setPluginUserEnabled(plugin.id, true); });
      expect(panelOpeners.has('connect-log')).toBe(true);
      expect(live).toBe(withOpener);
      expect(panelOpeners.get('connect-log')!.isOpen!()).toBe(false);
    } finally {
      try { plugin.dispose(); } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
        _resetConnectStore();
      }
    }
  });
});

describe('A — the shells: a FloatingPanel X and a LeftPanel X survive a cold, stale dispatch', () => {
  afterEach(() => { cleanup(); });
  function Shells({ floating, docked }: { floating: WindowFlag; docked: WindowFlag }) {
    const f = useSyncExternalStore(floating.subscribe, floating.get);
    const d = useSyncExternalStore(docked.subscribe, docked.get);
    return <>
      <FloatingPanel open={f} title="Floating" panelId="fix5-floating" registeredWindow={{ panelId: 'fix5-floating' }}><div>f</div></FloatingPanel>
      {d && <LeftPanel title="Docked" registeredWindow={{ panelId: 'fix5-docked' }}><div>d</div></LeftPanel>}
    </>;
  }
  it.each(['Floating', 'Docked'] as const)('%s', async (which) => {
    const viewer = coreViewer();
    const floating = createWindowFlag(), docked = createWindowFlag();
    floating.set(true); docked.set(true);
    releases.push(registerFlagWindow('fix5-floating', 'tool', 'Floating', floating), registerFlagWindow('fix5-docked', 'docked', 'Docked', docked));
    render(<RVViewerProvider value={viewer}><Shells floating={floating} docked={docked} /></RVViewerProvider>);
    commandRegistry.invalidateImpl('ui.panel.close');
    const region = which === 'Floating' ? screen.getByText('f') : screen.getByText('d');
    const panel = (region.closest('[data-ui-panel]') ?? region.closest('[data-left-panel]')) as HTMLElement;
    const x = [...panel.querySelectorAll('button')].find(b => /^close/i.test(b.getAttribute('aria-label') ?? ''))!;
    fireEvent.click(x);
    (viewer as unknown as { documentOpenId: number }).documentOpenId = 7;
    const flag = which === 'Floating' ? floating : docked;
    await waitFor(() => expect(flag.get()).toBe(false));
  });
});

describe('D2 — opening Settings updates no other component while it renders', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  it('a plugin settings tab with a visibility rule registers it without a render-phase notify', () => {
    const error = vi.spyOn(console, 'error');
    const tab = {
      slot: 'settings-tab', component: () => null, label: 'Fix5', pluginId: 'fix5',
      visibilityId: 'fix5-settings-tab', visibilityRule: { hiddenIn: ['mode:fix5-never'] },
    };
    const viewer = { uiRegistry: { subscribe: () => () => {}, getSnapshot: () => 1, getSettingsTabs: () => [tab] } } as unknown as RVViewer;
    // Stands for every SlotRenderer: a component that follows the active contexts.
    function SlotLike() { useActiveContexts(); return null; }
    function SettingsLike() { return <span data-testid="sections">{usePluginSettingsSections(viewer).length}</span>; }
    render(<><SlotLike /><SettingsLike /></>);
    expect(screen.getByTestId('sections').textContent).toBe('1');
    expect(error.mock.calls.filter(c => String(c[0]).includes('Cannot update a component'))).toEqual([]);
  });
});

describe('D1 — right-click / shortcut puts the focus into the recents search field', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  it('in the same commit, even where no animation frame ever runs (a hidden or throttled tab)', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
    function Host({ open }: { open: boolean }) {
      return <>
        <button type="button" data-recent-documents-trigger data-testid="trigger">Projects</button>
        <RecentDocumentsPopover open={open} entries={[]} rowStates={new Map()} modeLabel={() => undefined}
          busy={false} onOpen={() => {}} onClose={() => {}} />
      </>;
    }
    const view = render(<Host open={false} />);
    screen.getByTestId('trigger').focus();
    view.rerender(<Host open />);
    expect(document.activeElement).toBe(screen.getByTestId('recent-documents-search'));
  });
});