// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../core/rv-viewer';
import type { PluginContext } from '../core/rv-plugin-context';
import { MovableHandInteraction } from '../core/engine/rv-hand-move-gesture';
import { MovableGizmoController } from '../core/engine/rv-hand-move-gizmo';
import { movableHoverEntries } from '../core/hmi/movable-hover-menu';

/** The plugin reaches runtime capabilities only through PluginContext. Init never scans. */
export function activate(viewer: RVViewer): void {
  if (viewer.getPlugin('movable')) return;
  let interaction: MovableHandInteraction | undefined;
  let offState: (() => void) | undefined;
  let gizmo: MovableGizmoController | undefined;
  let context: PluginContext;
  let menu: { dispose(): void; changed(): void } | undefined;
  let generation = 0;
  const start = () => {
    const gen = ++generation;
    interaction?.activate(); gizmo?.activate();
    // Partial test/embedded contexts without a UI surface keep direct hand movement.
    void context.registerHoverMenu?.('movable', movableHoverEntries()).then(registration => {
      if (gen !== generation) { registration.dispose(); return; }
      menu?.dispose(); menu = registration;
    }).catch(error => { console.error('[Movable] Hover menu registration failed', error); });
  };
  const stop = () => {
    ++generation; menu?.dispose(); menu = undefined;
    gizmo?.dispose(); interaction?.dispose();
  };
  viewer.use({
    id: 'movable', core: true,
    init(_viewer: RVViewer, capabilities?: PluginContext) {
      context = capabilities!;
      interaction = new MovableHandInteraction(context.handMove);
      gizmo = new MovableGizmoController(context.handMove, () => menu?.changed());
      start();
      offState = context.events.on('plugins-changed', event => {
        if (event.id !== 'movable') return;
        if (event.kind === 'disabled') stop();
        if (event.kind === 'enabled') { start(); void interaction?.sceneReady(); }
      });
    },
    onModelLoaded() { start(); void interaction?.sceneReady().then(() => gizmo?.bind()); },
    onBeforeFrame() { interaction?.frame(); gizmo?.frame(); },
    onModelCleared() { ++generation; menu?.dispose(); menu = undefined; gizmo?.clear(); interaction?.clearModel(); },
    onDeactivate() { stop(); },
    onActivate() { start(); void interaction?.sceneReady(); },
    dispose() { offState?.(); stop(); },
  }, 'core');
}
