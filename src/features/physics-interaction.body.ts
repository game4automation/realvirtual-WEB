// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { RVKicker } from '../core/engine/rv-kicker';
import { RVResetZone } from '../core/engine/rv-reset-zone';

/** Owns per-viewer teardown only. MuJoCo handles contacts and pose resets. */
export class PhysicsInteractionPlugin implements RVViewerPlugin {
  readonly id = 'physics-interaction';
  readonly core = true;
  private context?: PluginContext;
  private generation = 0;
  init(_viewer: RVViewer, context?: PluginContext): void { this.context = context; }
  onModelCleared(): void {
    this.generation++;
    const events = this.context?.events;
    if (!events) return;
    for (const component of [...RVKicker.kickers, ...RVResetZone.resets]) {
      if (component.belongsTo(events)) component.dispose();
    }
  }
  onDeactivate(): void {
    this.generation++;
    const events = this.context?.events;
    if (!events) return;
    for (const component of [...RVKicker.kickers, ...RVResetZone.resets]) {
      if (component.belongsTo(events)) component.setSuspended(true);
    }
  }
  async onActivate(): Promise<void> {
    const ctx = this.context;
    const generation = ++this.generation;
    if (!ctx) return;
    await ctx.whenSceneReady();
    if (this.context !== ctx || generation !== this.generation) return;
    for (const component of [...RVKicker.kickers, ...RVResetZone.resets]) {
      if (component.belongsTo(ctx.events)) component.setSuspended(false);
    }
  }
  dispose(): void { this.onModelCleared(); this.context = undefined; }
}
export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('physics-interaction')) viewer.use(new PhysicsInteractionPlugin(), 'core');
}
