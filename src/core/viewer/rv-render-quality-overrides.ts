// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { logError } from '../engine/rv-debug';
import { activateRenderTiming } from '../engine/rv-render-timing';
import type { RVViewer } from '../rv-viewer';
import type { QualityEntries, VisualSettingsController } from './rv-viewer-visual-settings';
import type { PluginRenderQualityFacade, RenderQualityState } from '../rv-plugin-facades';

export type Contribution = Parameters<PluginRenderQualityFacade['set']>[0];
type Condition = 'capture' | 'strategy' | 'xr';
type Listener = { owner: symbol; fn: () => void; state: boolean };
export type QualityCall = Listener
  | { owner: symbol; value: Contribution; flags?: Condition[] }
  | { owner: symbol; present: boolean };
const MAX_ROUNDS = 32;
export type Entry = Contribution & { flags: Condition[] };

export interface QualityInputs {
  reflection: boolean;
  editor: boolean;
  ground: boolean;
  mode: string;
  reflector?: object | null;
  ao: string;
  available: boolean;
  interval: number;
  running: boolean;
  xr: boolean;
  strategy: boolean;
  capture?: boolean;
  wireframe?: boolean;
}

function same<T extends object>(a: T, b: T): boolean {
  return (Object.keys(a) as (keyof T)[]).every(k => a[k] === b[k]);
}

/** One per viewer. Registrations and mirror reports live here after replay. */
export class RenderQualityOverrides {
  readonly listeners = new Set<Listener>();
  readonly mirrors = new Set<symbol>();
  private attaching = false;
  private sources = new Set<symbol>();
  private last: QualityInputs;
  private appliedStrategy: boolean;
  private state: RenderQualityState;
  private observations: { state: RenderQualityState; listeners: Listener[] }[] = [];
  private delivering?: RenderQualityState;
  private depth = 0;
  private applying = false;
  private notifying = false;
  private dirty = false;

  constructor(
    private read: () => QualityInputs,
    private apply: (material: boolean, ao: boolean) => void,
    private entries: QualityEntries,
    private flags: () => Pick<QualityInputs, 'strategy' | 'xr' | 'capture'>,
    private visuals: Pick<VisualSettingsController, 'syncMirror'>,
  ) {
    // Wireframe is unconditional. Plugin suspensions always read the live flags.
    entries.skip = flags => this.suspended(flags);

    this.last = { ...read() };
    this.appliedStrategy = this.last.strategy;
    this.state = this.current(this.last);
  }

  samples(viewer: RVViewer, seq: number): ReturnType<PluginRenderQualityFacade['readSamples']> {
    if (viewer.isDisposed || !('renderTiming' in viewer.loop)) return { available: false };
    return { available: true, ...activateRenderTiming(viewer.loop).readSamples(seq) };
  }

  /** Replay only mutates the owner's records. Apply once after all calls have arrived. */
  accept(call: QualityCall, replay = false): void {
    const { owner } = call;
    if ('fn' in call) {
      this.listeners.add(call);
    } else if ('present' in call) {
      if (this.mirrors.has(owner) === call.present) return;
      if (call.present) this.mirrors.add(owner);
      else this.mirrors.delete(owner);
      if (!replay) this.mirror(owner);
    } else if (this.entries.replace(owner, call.value, call.flags) && !replay) {
      this.update(owner);
    }
  }

  detach(owner: symbol): void {
    for (const listener of this.listeners) if (listener.owner === owner) this.listeners.delete(listener);
    const mirror = this.mirrors.delete(owner);
    if (this.entries.delete(owner)) this.update(owner);
    else if (mirror) this.mirror(owner);
  }

  batch(run: () => void): void {
    this.depth++;
    try { run(); } finally { this.depth--; this.refresh(); }
  }

  private current(input: QualityInputs): RenderQualityState {
    const capture = !!input.capture;
    const { xr, running } = input;
    return {
      running, xr, capture, strategy: input.strategy && !capture && !xr,
      mirror: this.mirrors.size ? 'environment' : input.ground ? 'ground' : 'none',
    };
  }

  /** Read live flags even between strategy installation and activation. */
  interval(): number {
    let seconds = 0;
    for (const entry of this.entries.values()) {
      if (entry.frameIntervalS && !this.suspended(entry.flags)) seconds = Math.max(seconds, entry.frameIntervalS);
    }
    return seconds;
  }

  private suspended(conditions: Condition[]): boolean {
    if (!conditions.length) return false;
    const { strategy, xr, capture } = this.flags();
    return (!!capture && conditions.includes('capture')) || (xr && conditions.includes('xr'))
      || (strategy && !xr && !capture && conditions.includes('strategy'));
  }

  syncStrategy(active = this.flags().strategy): void {
    if (active === this.appliedStrategy) return;
    // A settings batch can resize and render before the final notification.
    if (this.depth) {
      this.applyCurrent();
      this.visuals.syncMirror?.();
    }
    this.refresh();
  }

  private applyCurrent(input = this.read()) {
    this.appliedStrategy = input.strategy;
    const value = this.entries.merge(input.reflection, input.ao !== 'off', input.interval);
    this.apply(value.reflection, value.ao);
  }

  assertIdle(): void {
    if (this.notifying) {
      throw new Error('render quality listeners must not change the render strategy or capture synchronously - defer with queueMicrotask(() => ...)');
    }
  }

  /** A capture inside a batch renders before the batch finishes. Only delivery may wait. */
  capture(run?: () => void): void {
    if (run || this.depth) {
      // Prepare at capture quality, but keep callbacks behind the video lock and
      // loop snapshot. On exit, let restoration finish before publishing the edge.
      this.depth++;
      try {
        this.applyCurrent();
        this.visuals.syncMirror?.();
        run?.();
      } finally { this.depth--; }
    }
    if (!this.depth) return this.refresh();
    this.dirty = true;
    this.record([...this.listeners]);
  }

  /** A synchronous capture can already have ended by the time its observer runs. */
  get snapshot(): RenderQualityState | undefined {
    return this.delivering && { ...this.delivering };
  }

  private record(pending: Listener[], initial = false): void {
    const state = this.current(this.read());
    if (!initial && same(state, this.state)) return;
    this.state = state;
    const listeners = pending.filter(l => l.state);
    if (listeners.length) this.observations.push({ state, listeners });
  }

  private notify(listener: Listener): void {
    if (this.listeners.has(listener)) this.invoke(listener.fn);
  }

  private invoke(fn: () => void): void {
    this.notifying = true;
    try { fn(); } catch (error) { console.error('[render-quality] listener failed', error); }
    finally { this.notifying = false; }
  }

  /** Drain changes made by listeners only after the current round. Snapshot subscriptions
   * so teardown can still cancel a queued callback and new listeners start next round. */
  refresh(attach = false): void {
    this.dirty = true;
    if (this.applying || this.depth) return;
    this.applying = true;
    try {
      for (let round = 0; this.dirty; round++) {
        this.dirty = false;
        const input = this.read();
        this.applyCurrent(input);
        // Installing an AO pass can change availability during application.
        const next = this.read();
        // Compare the inputs before applying. A pass created by our own release
        // changes availability, but must not echo that release back to us.
        const external = !same(input, { ...this.last, running: input.running });
        this.last = { ...next };
        const sources = this.sources;
        this.sources = new Set();
        if (round >= MAX_ROUNDS) {
          // Keep the last writes applied and settle the floor once without
          // restarting delivery when the mesh reports its final visibility.
          if (this.visuals.syncMirror) this.invoke(this.visuals.syncMirror);
          this.dirty = false;
          this.observations.length = 0;
          this.state = this.current(next);
          logError(`[render-quality] listeners did not converge after ${MAX_ROUNDS} rounds`);
          break;
        }
        const pending = [...this.listeners];
        if (attach) {
          // Compare against the user's live settings, including Wireframe. Select
          // recipients before callbacks can change the next round's contributions.
          const reflection = next.reflection && !next.editor && !next.wireframe;
          const ao = next.ao !== 'off' && next.available && !next.wireframe;
          const baseline = { reflection, ao, frameIntervalS: next.interval };
          // A mode change while loading can invalidate an earlier positive report.
          // The floor must check the actual mesh even when the baseline already
          // agrees with the merged permissions (including a missing editor floor).
          if (!reflection) this.mirrors.clear();
          const floor = this.visuals.syncMirror;
          const changedListeners = pending.filter(l => !l.state && l.fn !== floor &&
            !same(baseline, this.entries.merge(reflection, ao, next.interval, l.owner)));
          // Environment corrections are part of this snapshot, not another write.
          this.attaching = true;
          try {
            if (floor) this.invoke(floor);
            for (const l of changedListeners) this.notify(l);
          } finally { this.attaching = false; }
        } else {
          for (const l of pending) {
            const other = sources.size > 1 || (sources.size === 1 && !sources.has(l.owner));
            if (!l.state && (external || other)) this.notify(l);
          }
        }
        // Mirror reports from effective listeners belong to this round. Capture
        // edges recorded inside a settings batch retain their original order.
        this.record(pending, attach && !this.observations.length);
        attach = false;
        const observations = this.observations;
        this.observations = [];
        for (const { state, listeners } of observations) {
          this.delivering = state;
          try { for (const l of listeners) this.notify(l); }
          finally { this.delivering = undefined; }
        }
      }
    } finally { this.applying = false; }
  }

  private mirror(owner: symbol): void {
    if (this.attaching) return;
    // A mirror updated during application is a consequence of that change.
    // Recheck state without treating it as another contribution.
    if (this.applying || this.depth) this.dirty = true;
    else this.update(owner);
  }

  private update(owner: symbol): void {
    this.sources.add(owner);
    this.refresh();
  }
}

/** First use of the plugin API. Include any capture already in progress. */
export function install(v: RVViewer): void {
  const core = v['_visualSettingsController'];
  if (v.isDisposed || core.quality) return;
  const post = v['_postProcessing'], loop = v.loop;
  core.xr = core.flags().xr;
  const flags = {
    get capture() { return core.captures > 0; },
    get xr() { return !!core.xr; },
    get strategy() { return !!v['_renderStrategy']?.active; },
  };
  const quality = new RenderQualityOverrides(() => ({
    ...flags,
    mode: core.renderMode,
    reflection: core.material,
    wireframe: core.wireframeActive,
    editor: core['_editorReflectionSuppressed'],
    reflector: v['_groundReflector'],
    ground: !!v['_groundReflector'] && !core['_groundSuppressors'].size,
    ao: post.aoMode, available: post.aoAvailable, interval: loop.baseFrameInterval,
    running: !loop.isPaused && v.modes.activeMode !== 'editor' && loop.renderingMode !== 'off',
  }), (reflection, ao) => core.applyQuality(reflection, ao), core.entries, () => flags, core);

  for (const call of core.pendingQuality) quality.accept(call, true);
  core.pendingQuality.clear();
  core.quality = quality;
  const refresh = core.refreshQuality;
  loop.frameIntervalOverride = () => quality.interval();
  post.qualityChanged = refresh;
  v.on('simulation-pause-changed', refresh);
  v.on('mode-changed', refresh);
  // Standalone hosts can omit the simulation settings binding.
  const session = (xr: boolean) => {
    if (core.xr === xr) return;
    core.xr = xr;
    refresh();
  };
  v.on('xr-session-start', () => session(true));
  v.on('xr-session-end', () => session(false));
  quality.refresh(true);
}
