// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { getViewLockPolicy, setViewLockPolicy, subscribeViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { initializeViewBoot, getViewBootRequest } from '../src/core/rv-view-boot';
import { _resetStore, activateContext, useUIVisible } from '../src/core/hmi/ui-context-store';
import { HIERARCHY_BROWSER_GATE, hiddenLeftPanelSlots } from '../src/core/hmi/left-panel-visibility';
import { SignalBadge, useSignalForce } from '../src/core/hmi/rv-signal-badge';
import { SignalListItem } from '../src/core/hmi/SignalListItem';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { getSignalDragPhase, cancelSignalDrag } from '../src/core/hmi/signal-drag-store';
import { getForceConfirmOpen, resetForceConfirm, resolveForceConfirm } from '../src/core/hmi/force-confirm-store';
import { useProblems } from '../src/core/hmi/ProblemsPanel';
import { reportProblem, clearProblem } from '../src/core/hmi/problems-store';
import { TopBar } from '../src/core/hmi/TopBar';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { RVViewerProvider } from '../src/hooks/use-viewer';

// Keep the real TopBar and visibility/lpm stores; unrelated viewport controls are leaves.
vi.mock('../src/core/hmi/CameraBar', () => ({
  useCameraSegments: () => [], useFollowSegments: () => [], HmiToggleButton: () => null,
  useFpvActive: () => false, useFpvToggle: () => () => {}, FPV_ICON: null,
}));
vi.mock('../src/core/hmi/RenderModeBar', () => ({ useRenderModeSegment: () => null }));
vi.mock('../src/core/hmi/SoundSegment', () => ({ useSoundSegment: () => [] }));
vi.mock('../src/hooks/use-left-window-width', () => ({ useLeftWindowWidth: () => 0, useRightWindowWidth: () => 0 }));
vi.mock('../src/hooks/use-viewport-insets', () => ({ useViewportInsets: () => ({ top: 0 }) }));
vi.mock('../src/hooks/use-mobile-layout', () => ({ useMobileLayout: () => false, isMobileDevice: () => false }));
vi.mock('../src/hooks/use-mode', () => ({ useMode: () => ({ locked: true }) }));
vi.mock('../src/hooks/use-editor-plugin', () => ({
  useEditorPluginInstance: () => null,
  useEditorState: (select: (state: object) => unknown) => select({ panelOpen: true, settingsOpen: false, showInspector: true, selectedNodePath: 'Root' }),
}));
vi.mock('../src/core/hmi/rv-hierarchy-browser', () => ({ HierarchyBrowser: () => <div data-testid="hierarchy" /> }));
vi.mock('../src/core/hmi/rv-property-inspector', () => ({ PropertyInspector: () => <div data-testid="inspector" /> }));
vi.mock('../src/core/hmi/MachineControlPanel', () => ({ MachineControlPanel: () => null }));
vi.mock('../src/plugins/aas-link-plugin', () => ({ AasDetailPanel: () => null }));
vi.mock('../src/core/hmi/DocumentNavBar', () => ({ DocumentNavBar: () => null }));
vi.mock('../src/core/hmi/ModeDropdown', () => ({ ModeDropdown: () => null }));
vi.mock('../src/core/hmi/HMIShell', () => ({ SlotRenderer: () => null, getFloatingPanelRoot: () => null }));
vi.mock('../src/hooks/use-slot', () => ({ useSlot: () => [] }));

beforeEach(() => { _resetStore(); resetForceConfirm(); });
afterEach(() => { cleanup(); setViewLockPolicy({})(); _resetStore(); resetForceConfirm(); cancelSignalDrag(); });

describe('restricted-view panels', () => {
  it.each(['hierarchy', 'connect'])('releases the occupied %s slot when the policy hides its panel', panel => {
    const lpm = new LeftPanelManager();
    const viewer = { leftPanelManager: lpm, on: () => {}, off: () => {} } as unknown as RVViewer;
    setViewLockPolicy({ panels: { 'hierarchy-browser': true, 'connect-panel': true } });
    lpm.open(panel, 320);
    render(<RVViewerProvider value={viewer}><TopBar /></RVViewerProvider>);
    expect(lpm.activePanelWidth).toBe(320);
    act(() => { setViewLockPolicy({ panels: { 'hierarchy-browser': false, 'connect-panel': false } }); });
    expect(lpm.activePanel).toBeNull(); expect(lpm.activePanelWidth).toBe(0);
    expect(lpm.getSnapshot().left).toEqual({ activePanel: null, activePanelWidth: 0 });
  });

  it('has no policy without an owner and preserves normal and viewer TopBar gates', async () => {
    expect(getViewLockPolicy()).toEqual({});
    const lpm = new LeftPanelManager();
    const viewer = { leftPanelManager: lpm, on: () => {}, off: () => {} } as unknown as RVViewer;
    render(<RVViewerProvider value={viewer}><TopBar /></RVViewerProvider>);
    expect(screen.queryByTestId('hierarchy')).not.toBeNull();
    // The inspector is an on-demand chunk (plan-2510): its first mount arrives asynchronously.
    expect(await screen.findByTestId('inspector')).not.toBeNull();
    act(() => activateContext('mode:viewer'));
    expect(screen.queryByTestId('hierarchy')).toBeNull();
    expect(screen.queryByTestId('inspector')).toBeNull();
    act(() => { setViewLockPolicy({ panels: { 'hierarchy-browser': true, 'property-inspector': true } }); });
    expect(screen.queryByTestId('hierarchy')).not.toBeNull();
    expect(screen.queryByTestId('inspector')).not.toBeNull();
    act(() => { setViewLockPolicy({ panels: { 'hierarchy-browser': false, 'property-inspector': false } }); });
    expect(screen.queryByTestId('hierarchy')).toBeNull();
    expect(screen.queryByTestId('inspector')).toBeNull();
    expect(hiddenLeftPanelSlots({})).toContain('hierarchy');
  });

  it('reopens only the viewer gate, preserving other contexts and notifying mounted subscribers', () => {
    activateContext('mode:viewer');
    const { result } = renderHook(() => useUIVisible(HIERARCHY_BROWSER_GATE.id, { hiddenIn: ['mode:viewer', 'fpv'] }));
    expect(result.current).toBe(false);
    act(() => { setViewLockPolicy({ panels: { 'hierarchy-browser': true } }); });
    expect(result.current).toBe(true);
    act(() => activateContext('fpv'));
    expect(result.current).toBe(false);
  });

  it('publishes immutable policies and a stale owner cannot remove its successor', () => {
    const changed = vi.fn(); const off = subscribeViewLockPolicy(changed);
    const first = setViewLockPolicy({ disableForce: true });
    const second = setViewLockPolicy({ panels: { 'problems-panel': false } });
    first(); expect(getViewLockPolicy().panels?.['problems-panel']).toBe(false);
    second(); expect(getViewLockPolicy()).toEqual({});
    expect(changed).toHaveBeenCalledTimes(3); off();
  });

  it('keeps positive viewer-context requirements when reopening a panel', () => {
    activateContext('mode:viewer');
    setViewLockPolicy({ panels: { custom: true } });
    const { result } = renderHook(() => useUIVisible('custom', {
      shownOnlyInAny: ['mode:viewer'], hiddenIn: ['mode:viewer'],
    }));
    expect(result.current).toBe(true);
  });

  it('captures restricted boot once and refuses later attempts to replace it', () => {
    const viewer = {};
    initializeViewBoot(viewer, { restricted: true, entry: 'Case' }, { disableForce: true });
    initializeViewBoot(viewer, { restricted: false, entry: null });
    expect(getViewBootRequest(viewer)).toEqual({ restricted: true, entry: 'Case' });
    expect(getViewLockPolicy().disableForce).toBe(true);
  });
});

describe('visible signal rows stay read-only under the policy', () => {
  for (const list of [false, true]) for (const numeric of [false, true]) {
    it(`blocks click, numeric input, release, keyboard and drag (list=${list}, numeric=${numeric})`, () => {
      const store = new SignalStore();
      const plcType = numeric ? 'PLCOutputFloat' : 'PLCOutputBool';
      store.register('S', 'Root/S', numeric ? 2 : false, plcType);
      store.forceSignal('S', numeric ? 7 : true);
      const force = vi.spyOn(store, 'forceSignal'); const release = vi.spyOn(store, 'unforce');
      const viewer = { signalStore: store, registry: null } as unknown as RVViewer;
      setViewLockPolicy({ panels: { 'signal-list': true, 'property-inspector': true }, disableForce: true });
      const props = { viewer, direction: 'output' as const, plcType };
      const clicked = vi.fn();
      const { container } = render(list ? <SignalListItem {...props} name="S" onClick={clicked} /> : <SignalBadge {...props} signalName="S" />);
      const chip = container.querySelector('.MuiChip-root')!;
      fireEvent.click(chip);
      fireEvent.keyDown(chip, { key: 'Enter' }); fireEvent.keyUp(chip, { key: ' ' });
      fireEvent.keyDown(chip, { key: 'Backspace' }); fireEvent.keyDown(chip, { key: 'Delete' });
      fireEvent.pointerDown(chip, { button: 0, pointerType: 'mouse', shiftKey: true, clientX: 5, clientY: 5 });
      fireEvent.pointerMove(chip, { clientX: 50, clientY: 50 }); fireEvent.pointerUp(chip);
      expect(getSignalDragPhase()).toBe('idle');
      expect(container.querySelector('.MuiChip-deleteIcon')).toBeNull();
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(getForceConfirmOpen()).toBe(false);
      expect(force).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled(); expect(clicked).not.toHaveBeenCalled();
      expect(store.getForcedValue('S')).toBe(numeric ? 7 : true);
    });
  }

  it('rechecks a pending confirmation and stale force callbacks after the policy changes', async () => {
    const store = new SignalStore(); store.register('S', 'Root/S', false, 'PLCOutputBool');
    const viewer = { signalStore: store } as RVViewer;
    const { result } = renderHook(() => useSignalForce(viewer, 'S'));
    const old = result.current;
    let pending!: Promise<unknown>;
    act(() => { pending = old.toggle(); });
    expect(getForceConfirmOpen()).toBe(true);
    await act(async () => { setViewLockPolicy({ disableForce: true }); resolveForceConfirm(true); await pending; });
    await act(async () => { await old.force(true); await old.release(); });
    expect(store.isForced('S')).toBe(false);
    expect(result.current.enabled).toBe(false);
  });
});


describe('restricted diagnostics', () => {
  it('filters owning component types, including problems without a node, and reacts to policy changes', () => {
    const entries = [
      { id: 'lock-fault', code: 'signal-fault-conflict', componentType: 'SignalFault', nodePath: 'Root/Hidden' },
      { id: 'lock-case', code: 'scenario-unknown', componentType: 'Scenario' },
      { id: 'lock-normal', code: 'missing-reference', nodePath: 'Root/Other' },
    ];
    try {
      for (const entry of entries) reportProblem({ ...entry, severity: 'warning', title: entry.id, detail: entry.id });
      const { result } = renderHook(() => useProblems());
      expect(result.current.filter(p => p.id.startsWith('lock-'))).toHaveLength(3);
      act(() => { setViewLockPolicy({ hiddenComponentTypes: ['Scenario', 'SignalFault'] }); });
      expect(result.current.filter(p => p.id.startsWith('lock-')).map(p => p.id)).toEqual(['lock-normal']);
      act(() => { setViewLockPolicy({}); });
      expect(result.current.filter(p => p.id.startsWith('lock-'))).toHaveLength(3);
    } finally { act(() => { entries.forEach(entry => clearProblem(entry.id)); }); }
  });
});
