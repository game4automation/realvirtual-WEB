// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2510 — COLD desktop mount of the on-demand property inspector (its own file: a lazy
 * component resolves once per page, so the mobile test's arrival would make this one warm).
 *
 * The chunk is held back while the editor state — what the real panel reads — changes, and while
 * the selection is dismissed. The stand-in body reads the same editor state through the same hook.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { TopBar } from '../src/core/hmi/TopBar';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { propertyInspectorChunk } from '../src/core/hmi/LazyPropertyInspector';
import { _resetStore } from '../src/core/hmi/ui-context-store';

const chunk = vi.hoisted(() => {
  let open!: () => void;
  const arrived = new Promise<void>((resolve) => { open = resolve; });
  return { arrived, open, requested: 0 };
});
/** The editor state the TopBar gate and the panel read; the test drives it. */
const editor = vi.hoisted(() => {
  let state = { panelOpen: true, settingsOpen: false, showInspector: true, selectedNodePath: null as string | null, selectedNode: null };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set: (patch: Partial<typeof state>) => { state = { ...state, ...patch }; for (const l of listeners) l(); },
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
  };
});

vi.mock('../src/hooks/use-editor-plugin', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useEditorPluginInstance: () => null,
    useEditorState: (select: (state: object) => unknown) => useSyncExternalStore(editor.subscribe, () => select(editor.get())),
  };
});
vi.mock('../src/core/hmi/rv-property-inspector', async () => {
  const { useEditorState } = await import('../src/hooks/use-editor-plugin');
  return { PropertyInspector: () => <div data-testid="inspector">{useEditorState((s) => (s as { selectedNodePath: string | null }).selectedNodePath)}</div> };
});
vi.mock('../src/hooks/use-mobile-layout', () => ({ useMobileLayout: () => false, isMobileDevice: () => false }));
// Keep the real TopBar; unrelated viewport controls are leaves (as in view-lock-policy-panels).
vi.mock('../src/core/hmi/CameraBar', () => ({
  useCameraSegments: () => [], useFollowSegments: () => [], HmiToggleButton: () => null,
  useFpvActive: () => false, useFpvToggle: () => () => {}, FPV_ICON: null,
}));
vi.mock('../src/core/hmi/RenderModeBar', () => ({ useRenderModeSegment: () => null }));
vi.mock('../src/core/hmi/SoundSegment', () => ({ useSoundSegment: () => [] }));
vi.mock('../src/hooks/use-left-window-width', () => ({ useLeftWindowWidth: () => 0, useRightWindowWidth: () => 0 }));
vi.mock('../src/hooks/use-viewport-insets', () => ({ useViewportInsets: () => ({ top: 0 }) }));
vi.mock('../src/hooks/use-mode', () => ({ useMode: () => ({ locked: true }) }));
vi.mock('../src/core/hmi/rv-hierarchy-browser', () => ({ HierarchyBrowser: () => <div data-testid="hierarchy" /> }));
vi.mock('../src/core/hmi/MachineControlPanel', () => ({ MachineControlPanel: () => null }));
vi.mock('../src/plugins/aas-link-plugin', () => ({ AasDetailPanel: () => null }));
vi.mock('../src/core/hmi/DocumentNavBar', () => ({ DocumentNavBar: () => null }));
vi.mock('../src/core/hmi/ModeDropdown', () => ({ ModeDropdown: () => null }));
vi.mock('../src/core/hmi/HMIShell', () => ({ SlotRenderer: () => null, getFloatingPanelRoot: () => null }));
vi.mock('../src/hooks/use-slot', () => ({ useSlot: () => [] }));

// Hold the chunk back until the test lets it arrive. Installed before anything renders the host.
const loadChunk = propertyInspectorChunk.load;
propertyInspectorChunk.load = async () => {
  chunk.requested++;
  await chunk.arrived;
  return loadChunk();
};

afterEach(() => { cleanup(); _resetStore(); });

describe('property inspector on demand: cold desktop mount (plan-2510)', () => {
  it('requests the chunk on the first selection and survives changes and a dismissal while it loads', async () => {
    const viewer = { leftPanelManager: new LeftPanelManager(), on: () => {}, off: () => {} } as unknown as RVViewer;
    render(<RVViewerProvider value={viewer}><TopBar /></RVViewerProvider>);
    // Nothing selected: the gate is closed and the chunk is not asked for.
    expect(screen.getByTestId('hierarchy')).toBeTruthy();
    expect(chunk.requested).toBe(0);

    act(() => { editor.set({ selectedNodePath: 'Cell/A' }); });
    expect(chunk.requested).toBe(1);
    expect(screen.queryByTestId('inspector')).toBeNull();
    expect(screen.getByTestId('hierarchy')).toBeTruthy(); // the rest of the shell is not suspended

    // The selection changes, is dismissed and set again while the chunk is on its way.
    act(() => { editor.set({ selectedNodePath: 'Cell/B' }); });
    act(() => { editor.set({ selectedNodePath: null }); });
    expect(screen.queryByTestId('inspector')).toBeNull();
    act(() => { editor.set({ selectedNodePath: 'Cell/C' }); });
    expect(screen.queryByTestId('inspector')).toBeNull();

    await act(async () => { chunk.open(); await chunk.arrived; });
    expect((await screen.findByTestId('inspector')).textContent).toBe('Cell/C');
    expect(chunk.requested).toBe(1);

    // Dismissed after arrival: the panel goes; the next selection mounts it without a new request.
    act(() => { editor.set({ selectedNodePath: null }); });
    expect(screen.queryByTestId('inspector')).toBeNull();
    act(() => { editor.set({ selectedNodePath: 'Cell/D' }); });
    expect(screen.getByTestId('inspector').textContent).toBe('Cell/D');
    expect(chunk.requested).toBe(1);
  });
});
