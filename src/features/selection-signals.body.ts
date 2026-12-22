// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { isReleased } from '../core/rv-release-gate';
import { readLocalStorage } from '../core/hmi/rv-storage-keys';
import { HIERARCHY_OPEN_ON_3D_CLICK_KEY } from './selection-signals.keys';
import { ensureSignalsModeCommand } from './selection-signals-preferences';
import { getCapabilities } from '../core/engine/rv-component-registry';
import type { RvExtrasEditorPlugin } from '../core/hmi/rv-extras-editor';
import { ensureTestScopeCommandsRegistered } from '../core/testing/test-scope-command-descriptors';

export function activate(viewer: RVViewer): void | false {
  if (!isReleased('hierarchy.selectionSignals')) return false;
  if (!viewer.getPlugin('selection-signals')) viewer.use(new SelectionSignalsPlugin(), 'core');
}

/** The registry owns presentation; the plugin owns registration and teardown. */
export class SelectionSignalsPlugin implements RVViewerPlugin {
  readonly id = 'selection-signals';
  readonly core = true;
  private context: PluginContext | null = null;
  private viewer: RVViewer | null = null;
  private off: (() => void) | null = null;
  private generation = 0;
  private offClick: (() => void) | null = null;

  init(viewer: RVViewer, context?: PluginContext): void {
    if (!context) throw new Error('Selection signals requires a PluginContext');
    this.context = context;
    this.viewer = viewer;
    // signal.force / signal.unforce otherwise exist only once the MCP bridge bootstraps (AI control on).
    ensureTestScopeCommandsRegistered();
    ensureSignalsModeCommand();
    this.onActivate();
  }
  onActivate(): void {
    const viewer = this.viewer;
    const context = this.context;
    if (!context || !viewer || this.offClick) return;
    this.offClick = viewer.on('object-clicked', ({ path }) => revealOnClick(viewer, path));
    const generation = ++this.generation;
    void import('../core/hmi/hierarchy-sections').then(({ registerHierarchySection }) => {
      if (this.generation !== generation || viewer.isDisposed) return;
      this.off = registerHierarchySection(viewer, {
        id: this.id, title: 'Signals',
        load: async () => (await import('./selection-signals-hierarchy-section')).SelectionSignalsHierarchySection,
      }, { id: this.id, events: context.events });
    }).catch(error => console.error('[selection-signals] Registration failed', error));
  }
  // Installation survives model clear. The mounted section listens to model-cleared.
  onDeactivate(): void {
    this.generation++;
    this.off?.(); this.off = null;
    this.offClick?.(); this.offClick = null;
  }
  dispose(): void { this.onDeactivate(); this.context = null; this.viewer = null; }
}

/** Settings > Visual > "Open hierarchy on 3D click" (default off): a real viewport click that
 * selected an object reveals the selection in the hierarchy. Search, AI and API selections never
 * emit `object-clicked`, so they do not open it; action parts (buttons) keep their click. */
export function revealOnClick(viewer: RVViewer, hitPath: string): void {
  const editor = viewer.getPlugin<RvExtrasEditorPlugin>('rv-extras-editor');
  if (!editor || editor.panelOpen || editor.revealSuppressed || !isReleased('hierarchy.selectionSignals')
    || readLocalStorage(HIERARCHY_OPEN_ON_3D_CLICK_KEY) !== 'true'
    || viewer.registry?.getComponentTypes(hitPath).some(type => getCapabilities(type).pick === 'action')) return;
  const selection = viewer.selectionManager.getSnapshot();
  if (selection.primaryPath && selection.selectedPaths.includes(hitPath)) editor.selectAndReveal(selection.primaryPath, editor.getSnapshot().showInspector);
}
