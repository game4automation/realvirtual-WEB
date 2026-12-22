// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 P4, Codex fix round 4 — window openers and their owners.
 *
 *  - P4-4: the Script Editor opener follows a REAL plugin disable / enable
 *    through the viewer's plugin host (plugins 4, ui-surfaces 6).
 *  - P4-6: the CONNECT sub-windows (Settings, Log, Browse) are registered with
 *    the connect plugin, not by the lazily mounted panel: they open before the
 *    panel ever mounted, open their host, and report closed (and reopen it)
 *    after the host closed. Their host readiness serves start layouts.
 *  - P4-8: a targeted close closes only the window showing that target (CONNECT
 *    Browse, Inspector); an untargeted close is unchanged.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { panelOpeners, whenPanelHostReady } from '../src/core/hmi/panel-registry';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { registerConnectSubWindows } from '../src/core/hmi/connect-window-openers';
import {
  getConnectOptionsWindow, noteConnectOptionsIntent, resetConnectOptionsWindowForTests,
} from '../src/core/hmi/connect-options-window-store';
import { _resetConnectStore, getConnectSnapshot, setActiveInterface, setConnectLogOpen } from '../src/core/hmi/connect-store';
import { registerCoreWindows } from '../src/core/hmi/core-window-openers';
import type { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import type { RVViewer } from '../src/core/rv-viewer';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { SCRIPT_EDITOR_WINDOW } from '../src/core/hmi/script/script-editor-window';
import { createCoreViewer, resetModeStorage } from './helpers/core-toggle-viewer';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

const releases: (() => void)[] = [];
beforeAll(async () => { await preloadWindowCommandsForTests(); });
beforeEach(() => { _resetConnectStore(); resetConnectOptionsWindowForTests(); });
afterEach(() => {
  for (const release of releases.splice(0)) release();
  _resetConnectStore();
  resetConnectOptionsWindowForTests();
  localStorage.removeItem('rv-left-panel-active');
});

describe('Script Editor opener follows a real plugin disable / enable (Codex P4-4)', () => {
  it('leaves the registry on deactivation, returns on activation, goes on dispose', () => {
    resetModeStorage();
    const { viewer, internals, modes } = createCoreViewer();
    Object.assign(internals, {
      listeners: new Map(),
      // The plugin context API the web-component plugin calls (live controller, untrusted-run flag).
      _pluginContext: { forPlugin: () => ({ registerScriptLiveController: () => () => {}, setUntrustedScriptsRunning: () => {} }) },
    });
    const plugin = new WebComponentPlugin();
    viewer.use(plugin);
    modes.setMode('hmi');
    expect(panelOpeners.has(SCRIPT_EDITOR_WINDOW)).toBe(true);
    viewer.setPluginUserEnabled(plugin.id, false);
    expect(panelOpeners.has(SCRIPT_EDITOR_WINDOW)).toBe(false);
    viewer.setPluginUserEnabled(plugin.id, true);
    expect(panelOpeners.get(SCRIPT_EDITOR_WINDOW)).toMatchObject({ kind: 'context', title: 'Script Editor' });
    plugin.dispose();
    expect(panelOpeners.has(SCRIPT_EDITOR_WINDOW)).toBe(false);
  });
});

function connectHost() {
  const lpm = new LeftPanelManager();
  const viewer = { leftPanelManager: lpm, getPlugin: () => undefined } as unknown as RVViewer;
  const preloadHost = vi.fn(async () => {});
  releases.push(registerConnectSubWindows(lpm, { preloadHost }));
  const run = (id: string, args: Record<string, unknown>) => commandRegistry.execute(id, args, { viewer, origin: 'mcp' });
  return { lpm, viewer, preloadHost, run };
}

describe('CONNECT sub-windows are plugin-owned and open their host (Codex P4-6)', () => {
  it('open before the panel ever mounted: the host opens and the window reports open', async () => {
    const { lpm, run } = connectHost();
    expect(lpm.isOpen('connect')).toBe(false);
    expect(await run('ui.panel.open', { panelId: 'connect-log' })).toMatchObject({ ok: true, value: { open: true } });
    expect(lpm.isOpen('connect')).toBe(true);
    expect(getConnectSnapshot().logOpen).toBe(true);
    expect(panelOpeners.get('connect-log')!.isOpen!()).toBe(true);

    noteConnectOptionsIntent({ section: 'license' });
    expect(await run('ui.panel.open', { panelId: 'connect-options' })).toMatchObject({ ok: true });
    expect(getConnectOptionsWindow()).toMatchObject({ open: true, section: 'license' });
  });

  it('after the host closed: the windows report closed, Settings keeps its state, a toggle reopens host and window', async () => {
    const { lpm, run } = connectHost();
    await run('ui.panel.open', { panelId: 'connect-log' });
    await run('ui.panel.open', { panelId: 'connect-options' });
    lpm.close('connect');
    expect(panelOpeners.get('connect-log')!.isOpen!()).toBe(false); // nothing renders: not "open"
    // Settings is hidden with its host but keeps its state (plan-344: the panel stayed mounted,
    // ui-lazy-panels 'CONNECT keeps its settings-window state through close and reopen').
    expect(panelOpeners.get('connect-options')!.isOpen!()).toBe(false);
    expect(getConnectOptionsWindow().open).toBe(true);
    expect((await run('ui.panel.list', {}) as { value: { panels: Array<{ panelId: string; open: boolean }> } })
      .value.panels.find(p => p.panelId === 'connect-log')).toMatchObject({ open: false });
    expect(await run('ui.panel.toggle', { panelId: 'connect-log' })).toMatchObject({ ok: true, value: { open: true } });
    expect(lpm.isOpen('connect')).toBe(true);
    expect(panelOpeners.get('connect-log')!.isOpen!()).toBe(true);
    expect(panelOpeners.get('connect-options')!.isOpen!()).toBe(true); // shown again with its host
  });

  it('start layouts wait for the host chunk through each window\'s readiness; release removes everything', async () => {
    const lpm = new LeftPanelManager();
    const preloadHost = vi.fn(async () => {});
    const off = registerConnectSubWindows(lpm, { preloadHost });
    await whenPanelHostReady('connect-browse');
    expect(preloadHost).toHaveBeenCalledTimes(1);
    off();
    for (const id of ['connect-options', 'connect-log', 'connect-browse']) expect(panelOpeners.has(id)).toBe(false);
    await whenPanelHostReady('connect-browse');
    expect(preloadHost).toHaveBeenCalledTimes(1);
  });
});

describe('windows registered with their module (Codex P4-3)', () => {
  const viewer = { getPlugin: (id: string) => (id === 'multiuser' ? {} : undefined) } as unknown as RVViewer;
  const run = (id: string, args: Record<string, unknown>) => commandRegistry.execute(id, args, { viewer, origin: 'mcp' });

  it('PDF viewer: opens with a document target and page; the same document toggles it closed; other schemes are refused', async () => {
    const { closePdfViewer, getPdfViewerState, parsePdfDocumentTarget, pdfDocumentTarget } = await import('../src/core/hmi/pdf-viewer-store');
    try {
      const target = pdfDocumentTarget({ type: 'url', url: '/docs/manual.pdf' }, 3);
      expect(target).toBe('/docs/manual.pdf#page=3');
      expect(await run('ui.panel.open', { panelId: 'pdf-viewer', target })).toMatchObject({ ok: true, value: { open: true } });
      expect(getPdfViewerState()).toMatchObject({ open: true, url: '/docs/manual.pdf', initialPage: 3, title: 'manual.pdf' });
      // Another page of the same document is the same window: the toggle closes it.
      expect(await run('ui.panel.toggle', { panelId: 'pdf-viewer', target: '/docs/manual.pdf#page=7' }))
        .toMatchObject({ ok: true, value: { open: false } });
      expect(getPdfViewerState().open).toBe(false);
      expect(await run('ui.panel.open', { panelId: 'pdf-viewer', target: 'javascript:alert(1)' })).toMatchObject({ ok: false });
      expect(await run('ui.panel.open', { panelId: 'pdf-viewer' })).toMatchObject({ ok: false });
      expect(getPdfViewerState().open).toBe(false);
      // An AASX package entry round-trips through its address.
      const aas = pdfDocumentTarget({ type: 'blob', aasId: 'urn:x:1', zipPath: 'aasx/doc one.pdf', sourceKey: 'lib' }, 22);
      expect(parsePdfDocumentTarget(aas)).toEqual({
        source: { type: 'blob', aasId: 'urn:x:1', zipPath: 'aasx/doc one.pdf', sourceKey: 'lib' }, initialPage: 22,
      });
    } finally { closePdfViewer(); }
  });

  it('Multiuser: a tool window opened and closed through ui.panel.*', async () => {
    await import('../src/core/hmi/MultiuserPanel');
    const opener = panelOpeners.get('multiuser')!;
    expect(opener).toMatchObject({ kind: 'tool', title: 'Multiuser' });
    expect(await run('ui.panel.toggle', { panelId: 'multiuser' })).toMatchObject({ ok: true, value: { open: true } });
    expect(opener.isOpen!()).toBe(true);
    expect(await run('ui.panel.close', { panelId: 'multiuser' })).toMatchObject({ ok: true });
    expect(opener.isOpen!()).toBe(false);
  });

  it('JSON editor: the expand window of a shown field, addressed by the field', async () => {
    const { expandedJsonField, offerJsonExpandSlot } = await import('../src/core/hmi/json-editor/json-editor-window');
    expect(await run('ui.panel.open', { panelId: 'json-editor', target: 'field-1' }))
      .toMatchObject({ ok: false, reason: "No JSON field 'field-1' is shown" });
    // Slot shape of fix 7: the opener holds the expanded identity.
    const release = offerJsonExpandSlot('field-1', { expandRefusal: () => undefined, commit: () => {} });
    try {
      expect(await run('ui.panel.toggle', { panelId: 'json-editor', target: 'field-1' })).toMatchObject({ ok: true, value: { open: true } });
      expect(expandedJsonField()).toBe('field-1');
      expect(await run('ui.panel.toggle', { panelId: 'json-editor', target: 'field-1' })).toMatchObject({ ok: true, value: { open: false } });
      expect(expandedJsonField()).toBeNull();
    } finally { release(); }
  });
});

describe('a targeted close closes only that target (Codex P4-8)', () => {
  it('CONNECT Browse: another interface leaves the browser open; its own id or no target closes it', async () => {
    const { lpm, run } = connectHost();
    lpm.open('connect', 320);
    setActiveInterface('plc-a');
    expect(await run('ui.panel.close', { panelId: 'connect-browse', target: 'plc-b' })).toMatchObject({ ok: true });
    expect(getConnectSnapshot().activeInterfaceId).toBe('plc-a');
    expect(await run('ui.panel.close', { panelId: 'connect-browse', target: 'plc-a' })).toMatchObject({ ok: true });
    expect(getConnectSnapshot().activeInterfaceId).toBeNull();
    setActiveInterface('plc-a');
    expect(await run('ui.panel.close', { panelId: 'connect-browse' })).toMatchObject({ ok: true });
    expect(getConnectSnapshot().activeInterfaceId).toBeNull();
    setConnectLogOpen(false);
  });

  it('Inspector: a close for another node keeps the selection; its own node or no target clears it', async () => {
    const lpm = new LeftPanelManager();
    const nodeA = new Object3D(), nodeB = new Object3D();
    const addresses = new Map<Object3D, string>([[nodeA, 'occ#a'], [nodeB, 'occ#b']]);
    const viewer = {
      leftPanelManager: lpm, getPlugin: () => undefined,
      registry: { getAddressForNode: (n: Object3D) => addresses.get(n) ?? null },
    } as unknown as RVViewer;
    const clearSelection = vi.fn();
    const plugin = {
      getSnapshot: () => ({ showInspector: true, selectedNodePath: 'A', selectedNode: nodeA, settingsOpen: false }),
      getSelectedNode: () => nodeA, clearSelection, subscribe: () => () => {}, panelOpen: false,
    } as unknown as RvExtrasEditorPlugin;
    releases.push(registerCoreWindows(viewer, plugin));
    const run = (args: Record<string, unknown>) => commandRegistry.execute('ui.panel.close', args, { viewer, origin: 'mcp' });
    expect(await run({ panelId: 'property-inspector', target: 'occ#b' })).toMatchObject({ ok: true });
    expect(clearSelection).not.toHaveBeenCalled();
    expect(await run({ panelId: 'property-inspector', target: 'occ#a' })).toMatchObject({ ok: true });
    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(await run({ panelId: 'property-inspector' })).toMatchObject({ ok: true });
    expect(clearSelection).toHaveBeenCalledTimes(2);
  });
});
