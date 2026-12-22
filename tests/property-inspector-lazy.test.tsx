// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2510 — the property inspector is an on-demand chunk at both mount points.
 *
 * The panel module is replaced by a small body and the host's chunk request is held back until
 * the test lets it arrive, so the time while the chunk is loading can be observed: the mount point is up, nothing is
 * shown in its place, and what the panel reads on arrival is the CURRENT selection, not the one
 * that requested it.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { TopBar } from '../src/core/hmi/TopBar';
import { MobileSelectionSheet } from '../src/core/hmi/MobileSelectionSheet';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { propertyInspectorChunk } from '../src/core/hmi/LazyPropertyInspector';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { _resetStore } from '../src/core/hmi/ui-context-store';

const chunk = vi.hoisted(() => {
  let open!: () => void;
  const arrived = new Promise<void>((resolve) => { open = resolve; });
  return { arrived, open, requested: 0 };
});
const device = vi.hoisted(() => ({ mobile: true }));

vi.mock('../src/core/hmi/rv-property-inspector', async () => {
  const { useSelection } = await import('../src/hooks/use-selection');
  return { PropertyInspector: () => <div data-testid="inspector">{useSelection().primaryPath}</div> };
});
vi.mock('../src/hooks/use-mobile-layout', () => ({ useMobileLayout: () => device.mobile, isMobileDevice: () => false }));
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
vi.mock('../src/hooks/use-editor-plugin', () => ({
  useEditorPluginInstance: () => null,
  useEditorState: (select: (state: object) => unknown) => select({ panelOpen: true, settingsOpen: false, showInspector: true, selectedNodePath: 'Cell/B' }),
}));
vi.mock('../src/core/hmi/rv-hierarchy-browser', () => ({ HierarchyBrowser: () => <div data-testid="hierarchy" /> }));
vi.mock('../src/core/hmi/MachineControlPanel', () => ({ MachineControlPanel: () => null }));
vi.mock('../src/plugins/aas-link-plugin', () => ({ AasDetailPanel: () => null }));
vi.mock('../src/core/hmi/DocumentNavBar', () => ({ DocumentNavBar: () => null }));
vi.mock('../src/core/hmi/ModeDropdown', () => ({ ModeDropdown: () => null }));
vi.mock('../src/core/hmi/HMIShell', () => ({ SlotRenderer: () => null, getFloatingPanelRoot: () => null }));
vi.mock('../src/hooks/use-slot', () => ({ useSlot: () => [] }));

/** A viewer double with a selection the test drives and the `object-focus` event the sheet opens on. */
function viewerDouble() {
  let primaryPath: string | null = null;
  let snapshot = { primaryPath } as { primaryPath: string | null };
  const selectionListeners = new Set<() => void>();
  const events = new Map<string, Set<(payload: unknown) => void>>();
  const select = (path: string | null): void => {
    primaryPath = path; snapshot = { primaryPath };
    for (const listener of selectionListeners) listener();
  };
  const viewer = {
    leftPanelManager: new LeftPanelManager(),
    registry: null,
    selectionManager: {
      subscribe: (listener: () => void) => { selectionListeners.add(listener); return () => { selectionListeners.delete(listener); }; },
      getSnapshot: () => snapshot,
      select,
    },
    on: (event: string, listener: (payload: unknown) => void) => {
      let set = events.get(event);
      if (!set) { set = new Set(); events.set(event, set); }
      set.add(listener);
      return () => { set.delete(listener); };
    },
    off: () => {},
  } as unknown as RVViewer;
  const emit = (event: string, payload: unknown): void => { for (const l of events.get(event) ?? []) l(payload); };
  return { viewer, select, emit };
}

// Hold the chunk back until the test lets it arrive. Installed before anything renders the host.
const loadChunk = propertyInspectorChunk.load;
propertyInspectorChunk.load = async () => {
  chunk.requested++;
  await chunk.arrived;
  return loadChunk();
};

afterEach(() => { cleanup(); _resetStore(); });

describe('property inspector as an on-demand chunk (plan-2510)', () => {
  it('keeps the startup registrations the panel used to make by being imported', () => {
    // Importing the two mount points is all that has happened: the panel chunk was not requested.
    expect(chunk.requested).toBe(0);
    expect(fieldRendererRegistry.hasVisibility('Zone')).toBe(true);
    expect(commandRegistry.get('connection.add')).toBeTruthy();
    // Known without the private implementation too: 'unavailable' is an answer, 'unknown' is not.
    expect(commandRegistry.list().some((d) => d.id.startsWith('solidcraft.') || d.id.startsWith('cadlive.'))).toBe(true);
  });

  it('mobile sheet: opens at once, shows the latest selection when the chunk arrives', async () => {
    device.mobile = true;
    const { viewer, select, emit } = viewerDouble();
    render(<RVViewerProvider value={viewer}><MobileSelectionSheet /></RVViewerProvider>);
    expect(chunk.requested).toBe(0); // nothing selected: the chunk is not asked for

    act(() => { emit('object-focus', { path: 'Cell/A' }); });
    // The sheet is up while the chunk is still on its way; nothing stands in for the panel.
    expect(screen.getByLabelText('Close')).toBeTruthy();
    expect(screen.queryByTestId('inspector')).toBeNull();
    expect(chunk.requested).toBe(1);

    // Selection changes while the chunk loads.
    act(() => { select('Cell/B'); });
    expect(screen.queryByTestId('inspector')).toBeNull();
    expect(screen.getByLabelText('Close')).toBeTruthy();

    await act(async () => { chunk.open(); await chunk.arrived; });
    expect((await screen.findByTestId('inspector')).textContent).toBe('Cell/B');
    expect(chunk.requested).toBe(1);
  });

  it('desktop TopBar: mounts the panel through the same chunk', async () => {
    device.mobile = false;
    const { viewer, select } = viewerDouble();
    act(() => { select('Cell/B'); });
    render(<RVViewerProvider value={viewer}><TopBar /></RVViewerProvider>);
    const panel = await screen.findByTestId('inspector');
    expect(panel.textContent).toBe('Cell/B');
    expect(chunk.requested).toBe(1); // one chunk for both mount points
  });
});
