// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { PLUGIN_ORDER } from '../core/rv-plugin-order';
import { TickStage } from '../core/rv-tick-stages';
import { disposePoseSignals, samplePoseSignals, setPoseSignalsMode, suspendPoseSignals } from '../core/engine/rv-pose-signals';

/** Context-only host. Component init/scene-ready owns resolution; init scans nothing. */
export class PoseSignalsPlugin implements RVViewerPlugin {
  readonly id = 'pose-signals';
  readonly core = true;
  private context: PluginContext | null = null;
  private offs: Array<() => void> = [];
  private offClear: (() => void) | null = null;
  init(_viewer: RVViewer, context?: PluginContext): void {
    if (context) {
      this.context = context; setPoseSignalsMode(context.events, context.simulationMode, () => context.simulationMode);
      // Clearing a model must also release suspended components while disabled.
      this.offClear = context.events.on('model-cleared', () => disposePoseSignals(context.events, true));
      this.listen();
    }
  }
  private listen(): void {
    const ctx = this.context; if (!ctx || this.offs.length) return;
    this.offs.push(ctx.simLoop.onTick(TickStage.POST,
      () => samplePoseSignals(ctx.events, ctx.simulationMode), PLUGIN_ORDER.POSE_SIGNALS));
    this.offs.push(ctx.events.on('simulation-mode-changed', ({ mode }) => samplePoseSignals(ctx.events, mode)));
  }
  onDeactivate(): void {
    for (const off of this.offs.splice(0)) off();
    if (this.context) suspendPoseSignals(this.context.events, true);
  }
  async onActivate(): Promise<void> {
    const ctx = this.context; if (!ctx) return;
    this.listen(); await ctx.whenSceneReady();
    if (this.context === ctx && this.offs.length) {
      setPoseSignalsMode(ctx.events, ctx.simulationMode);
      suspendPoseSignals(ctx.events, false); samplePoseSignals(ctx.events, ctx.simulationMode);
    }
  }
  dispose(): void {
    this.onDeactivate(); this.offClear?.(); this.offClear = null;
    if (this.context) {
      disposePoseSignals(this.context.events);
      setPoseSignalsMode(this.context.events, this.context.simulationMode, null);
    }
    this.context = null;
  }
}
export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('pose-signals')) viewer.use(new PoseSignalsPlugin(), 'core');
}
