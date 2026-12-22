// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @rv-requires-private — exercises the viewer's real clickFromHit pipeline.

import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Object3D, Scene } from 'three';
import { RVViewer } from '../src/core/rv-viewer';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { EventEmitter } from '../src/core/rv-events';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SelectionManager } from '../src/core/engine/rv-selection-manager';
import { registerCapabilities } from '../src/core/engine/rv-component-registry';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { HIERARCHY_OPEN_ON_3D_CLICK_KEY } from '../src/features/selection-signals.keys';
import { SelectionSignalsHierarchySettings } from '../src/features/selection-signals-hierarchy-settings';
import { SelectionSignalsPlugin } from '../src/features/selection-signals.body';
import type { PluginContext } from '../src/core/rv-plugin-context';

registerCapabilities('HierarchyClickActionFixture', { pick: 'action' });
const releases: Array<() => void> = [];
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('rv-extras-editor-open', 'false');
  vi.stubGlobal('__RV_RELEASED_GATES__', ['hierarchy.selectionSignals']);
});
afterEach(() => {
  cleanup(); releases.splice(0).reverse().forEach(off => off());
  localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function fixture() {
  const events = new EventEmitter<ViewerEvents>();
  const registry = new NodeRegistry(); const scene = new Scene();
  const part = new Object3D(); part.name = 'Part'; scene.add(part); registry.registerNode('Part', part);
  const other = new Object3D(); other.name = 'Other'; scene.add(other); registry.registerNode('Other', other);
  const action = new Object3D(); action.name = 'Action'; action.userData.realvirtual = { HierarchyClickActionFixture: {} };
  scene.add(action); registry.registerNode('Action', action);
  registry.register('HierarchyClickActionFixture', 'Action', {});
  const selectionManager = new SelectionManager(); const leftPanelManager = new LeftPanelManager();
  const viewer = Object.assign(events, {
    registry, scene, currentModelRoot: scene, selectionManager, leftPanelManager,
    modes: { activeMode: 'hmi' }, contextMenu: { register() {} },
    highlighter: { clearSelection() {}, highlightSelection() {} },
    _clickChartMode: () => false, clearFocus() {},
    getPlugin: (id: string) => (id === 'rv-extras-editor' ? plugin : undefined),
  }) as unknown as RVViewer;
  selectionManager.init(viewer);
  const plugin = new RvExtrasEditorPlugin(); plugin.onModelLoaded({} as LoadResult, viewer);
  // The feature body owns the 3D-click listener (keeps it off the startup bundle).
  const feature = new SelectionSignalsPlugin(); feature.init(viewer, { events: viewer } as unknown as PluginContext);
  releases.push(() => { feature.dispose(); plugin.dispose(); selectionManager.dispose(); });
  const click = (path: string, shiftKey = false) => RVViewer.prototype.clickFromHit.call(viewer, { path }, { shiftKey });
  function UI() {
    const state = useSyncExternalStore(plugin.subscribe, plugin.getSnapshot);
    return <>
      <button onClick={event => click('Part', event.shiftKey)}>3D part</button>
      <button onClick={() => click('Action')}>3D action</button>
      <button onClick={() => plugin.togglePanel()}>Hierarchy</button>
      <output aria-label="Hierarchy open">{String(state.panelOpen)}</output>
      <output aria-label="Hierarchy selection">{state.selectedNodePath ?? 'none'}</output>
      <output aria-label="Inspector open">{String(state.showInspector)}</output>
    </>;
  }
  render(<UI />);
  return { viewer, plugin, part, other, click, selectionManager, leftPanelManager, feature };
}
const clickPart = (shiftKey = false) => fireEvent.click(screen.getByRole('button', { name: '3D part' }), { shiftKey });

describe('open hierarchy on 3D click (T9)', () => {
  it('defaults off, persists the actual settings switch, and hides it without the gate', () => {
    const ui = render(<SelectionSignalsHierarchySettings />);
    const toggle = screen.getByRole('switch', { name: 'Open hierarchy on 3D click' }) as HTMLInputElement;
    expect(toggle.checked).toBe(false); expect(localStorage.getItem(HIERARCHY_OPEN_ON_3D_CLICK_KEY)).toBeNull();
    fireEvent.click(toggle); expect(localStorage.getItem(HIERARCHY_OPEN_ON_3D_CLICK_KEY)).toBe('true');
    ui.unmount(); render(<SelectionSignalsHierarchySettings />);
    expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(true);
    cleanup(); vi.stubGlobal('__RV_RELEASED_GATES__', []); render(<SelectionSignalsHierarchySettings />);
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('opens and reveals the actual selected path, and reopens after another click on the same selection', () => {
    localStorage.setItem(HIERARCHY_OPEN_ON_3D_CLICK_KEY, 'true');
    const f = fixture();
    act(() => f.plugin.selectNode('Other', true));
    clickPart();
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: true, revealPath: 'Part', selectedNode: f.part, showInspector: true });
    expect(f.leftPanelManager.getSnapshot().activePanel).toBe('hierarchy');
    expect(screen.getByLabelText('Hierarchy selection').textContent).toBe(f.selectionManager.getSnapshot().primaryPath);
    act(() => f.plugin.clearReveal());
    fireEvent.click(screen.getByRole('button', { name: 'Hierarchy' }));
    clickPart(); // SelectionManager emits no second selection-changed for the same selection.
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: true, revealPath: 'Part', showInspector: true });
  });

  it('releases the click listener on deactivation and registers it once on reactivation', () => {
    localStorage.setItem(HIERARCHY_OPEN_ON_3D_CLICK_KEY, 'true'); const f = fixture();
    const reveal = vi.spyOn(f.plugin, 'selectAndReveal');
    act(() => f.feature.onDeactivate());
    clickPart();
    expect(f.plugin.getSnapshot().panelOpen).toBe(false);
    expect(reveal).not.toHaveBeenCalled();
    act(() => { f.feature.onActivate(); f.feature.onActivate(); });
    clickPart();
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: true, revealPath: 'Part' });
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it('keeps API selection closed and preserves the existing inspector visibility', () => {
    localStorage.setItem(HIERARCHY_OPEN_ON_3D_CLICK_KEY, 'true'); const f = fixture();
    act(() => f.selectionManager.select('Part'));
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: false, selectedNodePath: 'Part', showInspector: false });
    clickPart();
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: true, revealPath: 'Part', showInspector: false });
  });

  it.each(['off', 'unreleased', 'suppressed'] as const)('leaves a closed hierarchy closed when %s', reason => {
    const f = fixture();
    if (reason !== 'off') localStorage.setItem(HIERARCHY_OPEN_ON_3D_CLICK_KEY, 'true');
    if (reason === 'unreleased') vi.stubGlobal('__RV_RELEASED_GATES__', []);
    if (reason === 'suppressed') f.plugin.setRevealSuppressed(true);
    clickPart();
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: false, selectedNodePath: 'Part', revealPath: null });
    expect(f.selectionManager.getSnapshot().primaryPath).toBe('Part');
  });

  it('does not open for an action object even while another node remains selected', () => {
    localStorage.setItem(HIERARCHY_OPEN_ON_3D_CLICK_KEY, 'true'); const f = fixture();
    act(() => f.selectionManager.select('Other'));
    fireEvent.click(screen.getByRole('button', { name: '3D action' }));
    expect(f.selectionManager.getSnapshot().primaryPath).toBe('Other');
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: false, selectedNodePath: 'Other', selectedNode: f.other });
  });

  it('does not reopen on modifier deselection, with zero or several selected nodes', () => {
    localStorage.setItem(HIERARCHY_OPEN_ON_3D_CLICK_KEY, 'true'); const f = fixture();
    act(() => f.selectionManager.select('Part'));
    clickPart(true);
    expect(f.selectionManager.getSnapshot().primaryPath).toBeNull();
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: false, selectedNodePath: null });
    act(() => f.selectionManager.selectPaths(['Other', 'Part']));
    clickPart(true);
    expect(f.selectionManager.getSnapshot().primaryPath).toBe('Other');
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: false, selectedNodePath: 'Other', selectedNode: f.other });
  });

  it('keeps the existing selection-changed reveal in an open hierarchy and unregisters with the feature', () => {
    const f = fixture();
    fireEvent.click(screen.getByRole('button', { name: 'Hierarchy' }));
    act(() => f.selectionManager.select('Part'));
    expect(f.plugin.getSnapshot()).toMatchObject({ panelOpen: true, revealPath: 'Part' });
    act(() => { f.plugin.clearReveal(); f.plugin.setRevealSuppressed(true); f.selectionManager.select('Other'); });
    expect(f.plugin.getSnapshot()).toMatchObject({ selectedNodePath: 'Other', revealPath: null });
    fireEvent.click(screen.getByRole('button', { name: 'Hierarchy' }));
    localStorage.setItem(HIERARCHY_OPEN_ON_3D_CLICK_KEY, 'true');
    act(() => f.plugin.setRevealSuppressed(false));
    const reveal = vi.spyOn(f.plugin, 'selectAndReveal');
    clickPart(); expect(reveal).toHaveBeenCalledTimes(1);
    act(() => { f.plugin.togglePanel(); f.feature.dispose(); });
    clickPart(); expect(reveal).toHaveBeenCalledTimes(1);
  });
});
