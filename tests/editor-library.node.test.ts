// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2730 follow-up: the planner Library (panel + toggle + `layout-planner` window) in the asset editor,
// without the planner plugin participating in the editor (contract plugins 6).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/plugins/layout-planner/LayoutLibraryPanelHost', () => ({ LayoutLibraryPanelHost: () => null }));
vi.mock('../src/plugins/layout-planner/PlannerToolbarButtons', () => ({ PlannerLibraryButton: () => null }));

import { EDITOR_LIBRARY_UI_ID, installEditorLibrary } from '../src/plugins/layout-planner/editor-library';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { orphanedModeOwnedPanels } from '../src/core/hmi/mode-owned-panels';
import { LIBRARY_WINDOW_ID } from '../src/plugins/layout-planner/library-window';

type Listener = (data: { from: string | null; to: string }) => void;

function fakeViewer(activeMode: string | null) {
  const listeners = new Map<string, Set<Listener>>();
  const registered: Array<{ id: string; modes?: string[]; slots: Array<{ slot: string; order?: number }> }> = [];
  const unregistered: string[] = [];
  let open = false;
  const viewer = {
    modes: { activeMode },
    uiRegistry: {
      register: (group: { id: string; modes?: string[]; slots: Array<{ slot: string; order?: number }> }) => { registered.push(group); },
      unregister: (id: string) => { unregistered.push(id); },
    },
    leftPanelManager: {
      isOpen: (id: string) => id === LIBRARY_WINDOW_ID && open,
      open: (id: string) => { if (id === LIBRARY_WINDOW_ID) open = true; },
      close: (id: string) => { if (id === LIBRARY_WINDOW_ID) open = false; },
      subscribe: () => () => {},
    },
    on(event: string, cb: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
      return () => { listeners.get(event)?.delete(cb); };
    },
  };
  const switchMode = (from: string | null, to: string) => {
    for (const cb of listeners.get('mode-changing') ?? []) cb({ from, to });
    viewer.modes.activeMode = to;
    for (const cb of listeners.get('mode-changed') ?? []) cb({ from, to });
  };
  return { viewer, registered, unregistered, switchMode, isPanelOpen: () => open, setPanelOpen: (v: boolean) => { open = v; }, listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0) };
}

describe('editor library (plan-2730 follow-up)', () => {
  beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['editor.placeAsset']); panelOpeners.delete(LIBRARY_WINDOW_ID); });
  afterEach(() => { vi.unstubAllGlobals(); panelOpeners.delete(LIBRARY_WINDOW_ID); });

  it('registers the panel and the toggle as a separate group gated to the editor mode', () => {
    const f = fakeViewer('hmi');
    const off = installEditorLibrary(f.viewer as never);
    expect(f.registered).toHaveLength(1);
    expect(f.registered[0].id).toBe(EDITOR_LIBRARY_UI_ID);
    expect(f.registered[0].id).not.toBe('layout-planner');
    expect(f.registered[0].modes).toEqual(['editor']);
    expect(f.registered[0].slots.map(s => s.slot)).toEqual(['overlay', 'button-group']);
    off();
    expect(f.unregistered).toEqual([EDITOR_LIBRARY_UI_ID]);
  });

  it('registers the layout-planner window only while the editor mode is active', () => {
    const f = fakeViewer('hmi');
    const off = installEditorLibrary(f.viewer as never);
    expect(panelOpeners.has(LIBRARY_WINDOW_ID)).toBe(false);
    f.switchMode('hmi', 'editor');
    expect(panelOpeners.has(LIBRARY_WINDOW_ID)).toBe(true);
    f.setPanelOpen(true);
    f.switchMode('editor', 'hmi');
    expect(panelOpeners.has(LIBRARY_WINDOW_ID)).toBe(false);
    expect(f.isPanelOpen()).toBe(false);
    off();
  });

  it('registers at once when installed while the editor is active, and releases everything', () => {
    const f = fakeViewer('editor');
    const off = installEditorLibrary(f.viewer as never);
    expect(panelOpeners.has(LIBRARY_WINDOW_ID)).toBe(true);
    off();
    expect(panelOpeners.has(LIBRARY_WINDOW_ID)).toBe(false);
    expect(f.listenerCount()).toBe(0);
  });

  it('never removes the planner registration when switching editor -> planner', () => {
    const f = fakeViewer('editor');
    const off = installEditorLibrary(f.viewer as never);
    const plannerOpener = { isOpen: () => false, setOpen: () => undefined };
    // The editor's opener is released on mode-changing, before the planner registers its own.
    f.switchMode('editor', 'planner');
    panelOpeners.set(LIBRARY_WINDOW_ID, plannerOpener as never);
    off();
    expect(panelOpeners.get(LIBRARY_WINDOW_ID)).toBe(plannerOpener);
  });

  it('makes the editor an owner of the layout-planner panel while installed (mode-owned reconciler)', () => {
    const snap = { left: { activePanel: null, activePanelWidth: 0 }, right: { activePanel: LIBRARY_WINDOW_ID, activePanelWidth: 340 } };
    expect(orphanedModeOwnedPanels(snap, 'editor')).toEqual([LIBRARY_WINDOW_ID]);
    const f = fakeViewer('hmi');
    const off = installEditorLibrary(f.viewer as never);
    expect(orphanedModeOwnedPanels(snap, 'editor')).toEqual([]);
    expect(orphanedModeOwnedPanels(snap, 'hmi')).toEqual([LIBRARY_WINDOW_ID]);
    off();
    expect(orphanedModeOwnedPanels(snap, 'editor')).toEqual([LIBRARY_WINDOW_ID]);
  });

  it('does nothing while editor.placeAsset is unreleased', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const f = fakeViewer('editor');
    const off = installEditorLibrary(f.viewer as never);
    expect(f.registered).toHaveLength(0);
    expect(panelOpeners.has(LIBRARY_WINDOW_ID)).toBe(false);
    expect(f.listenerCount()).toBe(0);
    off();
  });
});
