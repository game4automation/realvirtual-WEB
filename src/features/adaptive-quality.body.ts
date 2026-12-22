// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import {
  ADAPTIVE_QUALITY_FEATURE as ID, ADAPTIVE_QUALITY_SET_COMMAND,
  getAdaptiveQualitySettings, subscribeAdaptiveQualitySettings,
  type AdaptiveQualityPluginAPI, type AdaptiveQualityStatus,
} from '../core/adaptive-quality-settings-store';
import { getInstructions, hideInstruction, showInstruction, type Instruction } from '../core/hmi/instruction-store';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import type { PluginRenderQualityFacade, RenderQualityState } from '../core/rv-plugin-facades';
import type { RVViewer } from '../core/rv-viewer';
import {
  AdaptiveLadder, BUDGET_MS, MAX_LEVEL, TICK_MS, contributionFor, leverIds, leverLabels,
  type Contribution, type LeverBase,
} from './adaptive-quality/ladder';

const OPTIONS: Parameters<PluginRenderQualityFacade['set']>[1] = { suspendDuring: ['capture', 'xr', 'strategy'] };
const SESSION = { notified: false };
const INTERNAL = typeof __RV_INTERNAL__ !== 'undefined' && __RV_INTERNAL__;

// Set holdLevel before startup or before disabling adaptation, since idle viewers do not poll.
function testLevel(): number | undefined {
  const level = (globalThis as { __rvAdaptiveQualityTest?: { holdLevel?: number } }).__rvAdaptiveQualityTest?.holdLevel;
  return level !== undefined && Number.isInteger(level) && level >= 0 && level <= MAX_LEVEL ? level : undefined;
}

export function activate(viewer: RVViewer): void | false {
  if (__RV_EMBED__) return false;
  if (!viewer.getPlugin(ID)) viewer.use(new AdaptiveQualityPlugin(), 'core');
}

function suspension(state: RenderQualityState): AdaptiveQualityStatus['suspendedBy'] {
  if (state.capture) return 'capture';
  if (state.xr) return 'xr';
  return state.strategy ? 'strategy' : null;
}

function notify(ctx: PluginContext, level: number, base: LeverBase): void {
  const text = `Quality lowered to keep the simulation smooth: ${leverLabels(level, base).join(', ')}.`;
  const toast: Instruction = {
    id: ID, text, anchor: { kind: 'edge', edge: 'bottom' }, style: 'toast',
    autoClearAfterMs: 10_000, dismissible: true,
  };
  // The context dispatches through the registry with this viewer and origin 'ui'.
  async function dispatch(command: string, args: unknown): Promise<void> {
    let reason: string;
    try {
      const result = await ctx.executeLayoutCommand(command, args);
      if (result.ok) return;
      reason = result.reason;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    // A late refusal must not revive a dismissed or disposed notice.
    if (getInstructions().some(item => item.actions === toast.actions)) showInstruction({ ...toast, text: `${text} ${reason}` });
  }
  toast.actions = [{ label: 'Switch off', onClick: () => dispatch(ADAPTIVE_QUALITY_SET_COMMAND, { enabled: false }) }];
  showInstruction(toast);
}

export class AdaptiveQualityPlugin implements RVViewerPlugin, AdaptiveQualityPluginAPI {
  readonly id = ID;
  readonly core = true;
  private ctx!: PluginContext;
  private quality!: PluginRenderQualityFacade;
  private readonly ladder = new AdaptiveLadder();
  private readonly contribution: Contribution = {};
  private base!: LeverBase;
  private off?: () => void;
  private ready = false;
  private generation = 0;
  private timer?: ReturnType<typeof setInterval>;
  declare private holding?: boolean;
  private sinceSeq?: number;
  private suspendedBy: AdaptiveQualityStatus['suspendedBy'] = null;

  constructor(private readonly session = SESSION) {}

  init(_viewer: RVViewer, ctx?: PluginContext): void {
    if (!ctx) throw new Error('Adaptive quality requires a PluginContext');
    this.ctx = ctx;
    this.quality = ctx.renderQuality;
    this.onActivate();
  }

  onActivate(): void {
    if (this.off) return;
    const offState = this.quality.state.onChange(this.sync);
    const offEffective = this.quality.onEffectiveChange(this.rebase);
    const offSettings = subscribeAdaptiveQualitySettings(this.sync);
    this.off = () => { offState(); offEffective(); offSettings(); };
    this.sync();
  }

  // A command may have installed the plugin before the first scene was ready.
  onModelLoaded(): void {
    const generation = ++this.generation;
    void this.ctx.whenSceneReady().then(() => {
      if (generation !== this.generation) return;
      this.ready = true;
      this.sync();
    });
  }

  onModelCleared(): void {
    ++this.generation;
    this.ready = false;
    this.stop();
    hideInstruction(ID);
  }

  onDeactivate(): void {
    this.off?.();
    this.off = undefined;
    this.stop();
    hideInstruction(ID);
  }

  dispose(): void {
    ++this.generation;
    this.onDeactivate();
  }

  status(): AdaptiveQualityStatus {
    const { level, trigger } = this.ladder;
    return {
      available: true, enabled: getAdaptiveQualitySettings().adaptiveQuality,
      active: this.timer !== undefined, level, levers: level ? leverIds(level, this.base) : [],
      trigger, cpuMsP95: this.ladder.p95(performance.now()), budgetMs: BUDGET_MS, suspendedBy: this.suspendedBy,
    };
  }

  private stop(): void {
    if (INTERNAL) this.holding = false;
    this.suspendedBy = null;
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
    const held = this.ladder.level > 0;
    this.ladder.reset(performance.now());
    if (held) this.quality.release();
  }

  private readonly sync = (): void => {
    if (!this.off || !this.ready) return;
    const enabled = getAdaptiveQualitySettings().adaptiveQuality;
    const state = this.quality.state.current();
    const hold = INTERNAL ? testLevel() : undefined;
    if (!state.running || (!enabled && hold === undefined)) {
      this.stop();
      if (!enabled) hideInstruction(ID);
      else this.suspendedBy = 'paused';
      return;
    }

    if (INTERNAL && this.holding && hold === undefined) this.stop();
    const starting = this.timer === undefined;
    const previous = this.suspendedBy;
    this.suspendedBy = suspension(state);
    if (starting) {
      this.ladder.reset(performance.now());
      this.base = this.quality.effectiveWithoutMe();
      this.timer = setInterval(this.tick, TICK_MS);
    }
    if (this.suspendedBy) {
      this.ladder.suspend();
    } else if (!starting && previous) {
      this.ladder.resume(performance.now());
      this.rebase();
    }
    if (INTERNAL && hold !== undefined) return this.tick();
    if (this.suspendedBy) return;
    // Installation delivers an initial state even when the flags are unchanged.
    if (starting || previous || this.sinceSeq === undefined) this.seek();
  };

  private seek(): void {
    // Ask only for the current cursor, without copying retained frames.
    const result = this.quality.readSamples(Number.MAX_SAFE_INTEGER);
    this.sinceSeq = result.available ? result.lastSeq : undefined;
  }

  private readonly rebase = (): void => {
    if (this.timer === undefined || this.suspendedBy || suspension(this.quality.state.current())) return;
    // The seam publishes changes synchronously. Keep its snapshot off the timer path.
    this.base = this.quality.effectiveWithoutMe();
    if (!this.ladder.level) return;
    if (INTERNAL && testLevel() !== undefined) return this.apply();
    const level = this.ladder.level;
    if (this.ladder.rebase(this.base, performance.now()) !== level) this.seek();
    this.apply();
  };

  private readonly tick = (): void => {
    if (INTERNAL) {
      const hold = testLevel();
      if (hold !== undefined) {
        this.holding = true;
        this.ladder.trigger = null;
        if (hold !== this.ladder.level) {
          this.ladder.level = hold;
          this.apply();
        }
        return;
      }
      if (this.holding) return this.sync();
    }
    if (this.suspendedBy) return;
    if (this.sinceSeq === undefined) {
      this.seek();
      return;
    }
    const result = this.quality.readSamples(this.sinceSeq);
    if (!result.available) return;
    this.sinceSeq = result.lastSeq;
    if (result.overrun) this.ladder.markOverrun();
    for (let i = 0; i < result.samples.length; i++) {
      const sample = result.samples[i];
      this.ladder.addSample(sample.tMs, sample.cpuMs);
    }
    const previous = this.ladder.level;
    const level = this.ladder.evaluate(performance.now(), this.quality.renderBound() === true, this.base);
    if (level === previous) return;
    this.apply();
    if (level > previous && !this.session.notified) {
      this.session.notified = true;
      notify(this.ctx, level, this.base);
    }
  };

  private apply(): void {
    const level = this.ladder.level;
    if (!level) this.quality.release();
    else this.quality.set(contributionFor(level, this.base, this.contribution), OPTIONS);
  }
}
