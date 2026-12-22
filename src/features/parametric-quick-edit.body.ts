// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../core/rv-viewer';
import { Tune } from '@mui/icons-material';
import { registerHoverMenu } from '../core/hmi/register-hover-menu';
import type { CommandContext } from '../core/hmi/rv-command-registry';
import { commandRegistry } from '../core/hmi/rv-command-registry';
import { componentActionRegistry } from '../core/hmi/rv-component-action-registry';
import { ParametricWindowsHost } from '../core/hmi/ParametricWindowsHost';
import { parametricWindowPanelId, parametricWindowsFor, type ParametricWindowTarget } from '../core/hmi/parametric-window-store';
import { parametricFamilyOf, parametricTarget, resolveParametricAddress } from '../core/hmi/tooltip/parametric-tooltip-target';
import {
  attachParametricWindowsView, PARAMETRIC_PANEL, PARAMETRIC_QUICK_EDIT_FEATURE, releaseParametricWindows,
} from './parametric-quick-edit.register';

/** The open window of one family occurrence address: by its stored address, else by its occurrence key. */
function windowOf(viewer: RVViewer, address: string): ParametricWindowTarget | undefined {
  const windows = parametricWindowsFor(viewer).getSnapshot();
  const same = windows.find(w => w.address === address);
  if (same) return same;
  const node = resolveParametricAddress(viewer, address);
  const key = node ? parametricTarget(viewer, node)?.key : undefined;
  return key === undefined ? undefined : windows.find(w => w.key === key);
}

/**
 * Open adds or focuses the window of `address`; close with an address closes
 * ONLY that window (plan-2578 P4, multi-instance), without one every window.
 */
export function setParametricPanelOpen(open: boolean, address: string | undefined, ctx: CommandContext): string | void {
  const store = parametricWindowsFor(ctx.viewer);
  if (!open) {
    if (address === undefined) { store.close(); return; }
    const window = windowOf(ctx.viewer, address);
    if (window) store.close(window.key);
    return;
  }
  return store.open(address);
}

/**
 * The instance panelId of `address`: the open window's, else the fixed id that
 * window WILL have (its occurrence key), so a start layout's geometry and
 * collapse land on that instance before it opens (Codex P4-7).
 */
function instancePanelId(viewer: RVViewer, address: string): string | undefined {
  const open = windowOf(viewer, address);
  if (open) return open.panelId;
  const node = resolveParametricAddress(viewer, address);
  const key = node ? parametricTarget(viewer, node)?.key : undefined;
  return key === undefined ? undefined : parametricWindowPanelId(key);
}

/** The lifecycle owner of the attached view and the opener: a core plugin per viewer. */
const PARAMETRIC_WINDOWS_LIFECYCLE = 'parametric-quick-edit-windows';
const detachOf = new WeakMap<RVViewer, () => void>();

let registered = false;
export function activate(viewer: RVViewer): void {
  viewer.uiRegistry.register({ id: PARAMETRIC_QUICK_EDIT_FEATURE,
    slots: [{ slot: 'overlay', component: ParametricWindowsHost }] });
  // The thin opener learns the open windows from here: toggle state, start-layout capture.
  const store = parametricWindowsFor(viewer);
  detachOf.get(viewer)?.();
  detachOf.set(viewer, attachParametricWindowsView({
    viewer,
    isOpen: address => (address === undefined ? store.getSnapshot().length > 0 : !!windowOf(viewer, address)),
    instances: () => store.getSnapshot().map(w => ({ target: w.address, panelId: w.panelId, open: true })),
    currentPanelId: address => (address === undefined ? undefined : instancePanelId(viewer, address)),
    subscribe: store.subscribe,
    close: address => {
      if (address === undefined) { store.close(); return; }
      const window = windowOf(viewer, address);
      if (window) store.close(window.key);
    },
  }));
  // Released with the viewer (plugins 4): its view stops listening to the window
  // store and the opener goes, so nothing of this viewer outlives it (Codex P4-9).
  if (!viewer.getPlugin(PARAMETRIC_WINDOWS_LIFECYCLE)) {
    viewer.use({
      id: PARAMETRIC_WINDOWS_LIFECYCLE, core: true,
      dispose: () => {
        releaseParametricWindows(viewer, () => { detachOf.get(viewer)?.(); detachOf.delete(viewer); });
      },
    }, 'core');
  }
  // The hover-menu entry is the window's toggle (W3): a second press on the same family closes it.
  registerHoverMenu(viewer, PARAMETRIC_QUICK_EDIT_FEATURE, [{
    id: 'parametric.edit-parameters', label: 'Edit parameters', icon: Tune,
    appliesTo: ctx => {
      const family = parametricFamilyOf(ctx.node);
      return !!family && !!ctx.viewer.registry?.getAddressForNode(family);
    },
    command: { id: 'ui.panel.toggle', args: ctx => ({ panelId: PARAMETRIC_PANEL,
      target: ctx.viewer.registry?.getAddressForNode(parametricFamilyOf(ctx.node)!) }) },
  }]);
  // The context-menu entry is the window's toggle too (W3, Codex P4-2): the same
  // family again closes its window.
  viewer.contextMenu.register({ pluginId: PARAMETRIC_QUICK_EDIT_FEATURE, items: [{
    id: 'parametric.open-window', label: 'Open in window', order: 56,
    condition: target => !!parametricFamilyOf(target.node),
    command: { id: 'ui.panel.toggle', args: target => ({ panelId: PARAMETRIC_PANEL,
      target: viewer.registry?.getAddressForNode(parametricFamilyOf(target.node)!) }) },
  }] });
  if (registered) return;
  registered = true;
  // The inspector button and the title double-click toggle the window too (W3).
  componentActionRegistry.register('ParametricComponent', [{
    id: 'parametric.open-window', label: 'Open in window', titleDoubleClick: true,
    command: { id: 'ui.panel.toggle', args: ctx => ({ panelId: PARAMETRIC_PANEL, target: ctx.viewer.registry?.getAddressForNode(ctx.node) }) },
    onClick: ctx => { void commandRegistry.execute('ui.panel.toggle',
      { panelId: PARAMETRIC_PANEL, target: ctx.viewer.registry?.getAddressForNode(ctx.node) }, { viewer: ctx.viewer, origin: 'ui' }); },
  }]);
}
