// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The core docked windows in the panel registry (plan-2578 P4, ui-surfaces
 * W2/W11): Hierarchy, Settings, the property Inspector and Annotations, the Set
 * Transform context window, plus the full-screen overlays Projects and Welcome. Their
 * open state lives where it always lived (the editor plugin and the
 * LeftPanelManager); the openers are closures over it, so `ui.panel.list` lists
 * them, `ui.panel.open/close/toggle` drive them, and the activity-bar toggles
 * and the X dispatch those commands. Registered by the editor plugin for the
 * viewer's lifetime, released on its dispose (plugins 4).
 */

import type { RVViewer } from '../rv-viewer';
import type { RvExtrasEditorPlugin } from './rv-extras-editor';
import { nodeTargets, registerDockedWindow, registerStoreWindow } from './register-window';
import { ANNOTATION_PANEL_WIDTH, SETTINGS_PANEL_WIDTH } from './layout-constants';
import { isSettingsLocked } from './rv-app-config';
import {
  closeSetPositionDialog, isSetPositionDialogOpen, openSetPositionDialog, subscribeSetPositionDialog,
} from './SetPositionDialog';
import { knownSensorHistoryRef, sensorHistoryStore } from './sensor-history-store';
import {
  closeProjectsDashboard, getProjectsDashboardSnapshot, openProjectsDashboard, subscribeProjectsDashboard,
} from './projects/projects-dashboard-store';
import {
  WELCOME_TERMS_REFUSAL, isWelcomeModalOpen, isWelcomeMustAccept, requestWelcomeModal, requestWelcomeModalClose,
  subscribeWelcomeModal,
} from './welcome-modal-store';

export function registerCoreWindows(viewer: RVViewer, plugin: RvExtrasEditorPlugin): () => void {
  const lpm = viewer.leftPanelManager as RVViewer['leftPanelManager'] | undefined;
  if (!lpm) return () => {}; // a viewer stand-in without docked windows (tests, headless)
  const { addressOf, addressOfNode, pathOf } = nodeTargets(viewer);
  const inspectorShown = (): boolean => {
    const s = plugin.getSnapshot();
    return s.showInspector && (s.selectedNodePath !== null || s.selectedNode !== null);
  };
  const selectedPath = (): string | null => {
    const node = plugin.getSelectedNode();
    return (node && viewer.registry?.getPathForNode(node)) || null;
  };
  const selectedAddress = (): string | undefined => addressOfNode(plugin.getSelectedNode());
  const inspectorTarget = (): string | undefined => (inspectorShown() ? selectedAddress() : undefined);
  const noTarget = (target: string | undefined): string =>
    (target === undefined ? 'Nothing is selected: pass the address of a node as target' : `No node at '${target}'`);
  const offs = [
    registerDockedWindow(lpm, 'hierarchy', {
      title: 'Hierarchy',
      isOpen: () => plugin.panelOpen,
      subscribe: plugin.subscribe,
      open: () => { if (!plugin.panelOpen) plugin.togglePanel(); },
      close: () => { if (plugin.panelOpen) plugin.togglePanel(); },
    }),
    registerDockedWindow(lpm, 'settings', {
      title: 'Settings',
      isOpen: () => plugin.getSnapshot().settingsOpen,
      subscribe: plugin.subscribe,
      open: () => {
        if (isSettingsLocked()) return 'Settings are locked in this deployment';
        plugin.setSettingsOpen(true);
        lpm.open('settings', SETTINGS_PANEL_WIDTH);
      },
      close: () => { plugin.setSettingsOpen(false); lpm.close('settings'); },
    }),
    registerDockedWindow(lpm, 'annotations', {
      title: 'Annotations',
      // The per-model annotation plugin backs the window; without it the slot would be dropped.
      open: () => {
        if (!viewer.getPlugin('annotations')) return 'This model has no annotations';
        lpm.open('annotations', ANNOTATION_PANEL_WIDTH);
      },
    }),
    // The inspector shows ONE node: its target is that node's address. Opening
    // without a target shows the current selection; with one it selects the
    // node (a second target retargets, multiInstance false). Closing clears the
    // selection, as its X always did — a close WITH a target only while the
    // inspector shows that node (Codex P4-8).
    registerStoreWindow('property-inspector', {
      kind: 'docked',
      title: 'Inspector',
      subscribe: plugin.subscribe,
      currentTarget: inspectorTarget,
      shown: () => inspectorShown() && (inspectorTarget() ?? true),
      close: () => plugin.clearSelection(),
      open: (target) => {
        if (target === undefined) {
          const node = plugin.getSelectedNode();
          if (!node) return noTarget(target);
          const path = selectedPath();
          if (path) plugin.selectAndReveal(path, true);
          else plugin.selectObject(node, true);
          return;
        }
        const path = pathOf(target);
        if (!path) return noTarget(target);
        plugin.selectAndReveal(path, true);
      },
    }),
    // Set Transform: a context window for the node it edits (W3). One window;
    // another target retargets it, the same target on a toggle closes it.
    registerStoreWindow('set-position', {
      kind: 'context',
      title: 'Set Transform',
      subscribe: (fn) => { const a = subscribeSetPositionDialog(fn), b = plugin.subscribe(fn); return () => { a(); b(); }; },
      // No `currentTarget`: any node can be its target, so a start layout must not
      // record it as a component reference (capture needs a component type).
      shown: () => isSetPositionDialogOpen() && (selectedAddress() ?? true),
      close: closeSetPositionDialog,
      open: (target) => {
        const path = target === undefined ? selectedPath() : pathOf(target);
        if (!path) return noTarget(target);
        openSetPositionDialog(viewer, [path]);
      },
    }),
    // Sensor history: a context window for one sensor node (W3), one at a time.
    // It exists only for a sensor: an addressless trigger is refused before a
    // toggle could close another sensor's history (Codex N1).
    registerStoreWindow('sensor-history', {
      kind: 'context',
      title: 'Sensor history',
      subscribe: sensorHistoryStore.subscribe,
      targetRequired: 'Pass the address of a sensor as target',
      shown: () => {
        const active = sensorHistoryStore.getSnapshot().activeSensor;
        return !!active && (addressOf(active.path) ?? true);
      },
      close: () => sensorHistoryStore.close(),
      open: (target) => {
        const path = pathOf(target!);
        if (!path) return `No node at '${target}'`;
        sensorHistoryStore.open(knownSensorHistoryRef(path) ?? { path, label: viewer.registry?.getNode(path)?.name ?? path, isInt: false });
      },
    }),
    // The PDF viewer (W1 child-modal exception) registers its own opener with
    // its module (pdf-viewer-store): target = the document address + #page=N.
    // The two full-screen overlays (W1 named exception, W11). The dashboard
    // reopens where it was left (projects-dashboard-store); Welcome in its
    // forced terms state refuses to close (W4) — through `ui.panel.close` with
    // the reason, through a toggle by its own close request, which it ignores.
    registerStoreWindow('projects', {
      kind: 'overlay',
      title: 'Projects',
      shown: () => getProjectsDashboardSnapshot().open,
      subscribe: subscribeProjectsDashboard,
      open: () => openProjectsDashboard(),
      close: () => closeProjectsDashboard(),
    }),
    registerStoreWindow('welcome', {
      kind: 'overlay',
      title: 'Welcome',
      shown: isWelcomeModalOpen,
      subscribe: subscribeWelcomeModal,
      closeRefusal: () => (isWelcomeMustAccept() ? WELCOME_TERMS_REFUSAL : undefined),
      open: () => requestWelcomeModal(),
      close: () => (isWelcomeMustAccept() ? WELCOME_TERMS_REFUSAL : requestWelcomeModalClose()),
    }),
  ];
  return () => { for (const off of offs) off(); };
}