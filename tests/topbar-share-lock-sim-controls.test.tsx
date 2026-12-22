// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { TopBar } from '../src/core/hmi/TopBar';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { receiverModes } from './helpers/receiver-lock-fixture';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import type { RVViewer } from '../src/core/rv-viewer';

const MOCKS = vi.hoisted(() => ({
  empty: [] as never[],
  leadingSlots: [{}],
  viewportInsets: { top: 0 },
  overlayVisibility: { present: [] },
  fpvToggle: () => {},
  editor: {
    plugin: null,
    state: {
      panelOpen: false, panelWidth: 280, inspectorWidth: 320, overlay: null,
      structureVersion: 0, selectedNode: null, selectedNodePath: null,
      revealPath: null, revealCollapseOthers: false, showInspector: false, settingsOpen: false,
    },
  },
}));

// Isolate unrelated panels; the real TopBar, useMode and ModeManager own the
// lock subscription and both slot mount decisions exercised below.
// importOriginal deadlocks on use-editor-plugin -> rv-extras-editor ->
// SetPositionDialog -> use-editor-plugin before the test timeout can start.
vi.mock('../src/hooks/use-editor-plugin', () => ({
  useEditorPlugin: () => MOCKS.editor,
  useEditorPluginInstance: () => null,
  useEditorState: () => false,
}));
vi.mock('../src/hooks/use-mobile-layout', async importOriginal => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => true,
  isMobileDevice: () => true,
}));
vi.mock('../src/hooks/use-left-window-width', () => ({ useLeftWindowWidth: () => 0, useRightWindowWidth: () => 0 }));
vi.mock('../src/hooks/use-viewport-insets', () => ({ useViewportInsets: () => MOCKS.viewportInsets }));
vi.mock('../src/hooks/use-overlay-visible', async importOriginal => ({
  ...await importOriginal<typeof import('../src/hooks/use-overlay-visible')>(),
  useOverlayVisibilityState: () => MOCKS.overlayVisibility,
}));
vi.mock('../src/hooks/use-slot', () => ({ useSlot: (slot: string) => slot === 'toolbar-button-leading' ? MOCKS.leadingSlots : MOCKS.empty }));
vi.mock('../src/core/hmi/ui-context-store', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/ui-context-store')>(),
  useUIVisible: (id: string) => id === 'toolbar-leading-slot',
}));
vi.mock('../src/core/hmi/CameraBar', () => ({ useCameraSegments: () => MOCKS.empty, useFollowSegments: () => MOCKS.empty,
  HmiToggleButton: () => null, useFpvActive: () => false, useFpvToggle: () => MOCKS.fpvToggle, FPV_ICON: null }));
vi.mock('../src/core/hmi/RenderModeBar', () => ({ useRenderModeSegment: () => null }));
vi.mock('../src/core/hmi/SoundSegment', () => ({ useSoundSegment: () => MOCKS.empty }));
vi.mock('../src/core/hmi/ModeDropdown', () => ({ ModeDropdown: () => null }));
vi.mock('../src/core/hmi/DocumentNavBar', () => ({ DocumentNavBar: () => null }));
vi.mock('../src/core/hmi/rv-hierarchy-browser', () => ({ HierarchyBrowser: () => null }));
vi.mock('../src/core/hmi/MachineControlPanel', () => ({ MachineControlPanel: () => null }));
vi.mock('../src/plugins/aas-link-plugin', () => ({ AasDetailPanel: () => null }));
vi.mock('../src/core/hmi/HMIShell', () => ({
  getFloatingPanelRoot: () => null,
  SlotRenderer: ({ slot }: { slot: string }) =>
    slot === 'toolbar-button-leading' ? <span>Play Pause Reset Speed</span>
      : slot === 'toolbar-status' ? <span>Simulation clock</span> : null,
}));

afterEach(() => { cleanup(); localStorage.removeItem('rv-active-mode'); });

it('reacts to lock sources, retaining clock and controls for all document locks and hiding both for deployment', async () => {
  const modes = receiverModes(); modes.beginDocument(1);
  const viewer = { modes, leftPanelManager: new LeftPanelManager(), on() {}, off() {}, groups: { groupCount: 0 } } as unknown as RVViewer;
  render(<RVViewerProvider value={viewer}><TopBar /></RVViewerProvider>);
  for (const source of ['model', 'share-link', 'demo', 'restricted'] as const) {
    await act(async () => { await modes.lock('commissioning', { source, docGen: 1 }); });
    expect(screen.getByText('Simulation clock')).toBeTruthy();
    expect(screen.getByText('Play Pause Reset Speed')).toBeTruthy();
  }
  await act(async () => { await modes.lock('commissioning', { source: 'deployment' }); });
  expect(screen.queryByText('Simulation clock')).toBeNull();
  expect(screen.queryByText('Play Pause Reset Speed')).toBeNull();
});
