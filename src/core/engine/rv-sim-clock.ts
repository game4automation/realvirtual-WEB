// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sim-clock — host side of the background simulation clock (plan-2330).
 *
 * One {@link SimClockHub} per page owns ONE dedicated worker
 * (`rv-sim-clock-worker.ts`) and fans its wake-ups out to every subscribed
 * {@link SimClockSource} — the main viewer and each embed vignette share it,
 * so a page with many vignettes still runs one worker.
 *
 * Lifecycle (finding 15):
 * - `start` / `stop` / `dispose` are idempotent on both the source and the hub.
 * - The worker is created on the first subscription and terminated when the
 *   last one leaves (no idle worker, no leak). Every (re)start carries a new
 *   generation; ticks of an older generation and ticks reaching a stopped
 *   source are discarded.
 * - A worker that cannot be created or fails to load marks the hub failed and
 *   reports ONE clear Problems entry. Without gateway ticks, rendered frames
 *   alone drive the loop and a hidden tab pauses.
 *
 * Wake interval per subscriber (plan-2360 Phase 1): every subscription carries
 * its own interval (default {@link SIM_CLOCK_WAKE_MS}). The worker runs at the
 * SMALLEST interval asked for; a subscriber with a larger interval is woken only
 * on its own raster (by wall time, so a browser that stretches the worker's
 * timer does not stretch the embed's cadence further). A main viewer asking for
 * 4 ms therefore leaves an embed on the same page at 16 ms.
 *
 * Achieved cadence (plan-2360 Phase 1): every source measures the wake-ups it
 * actually received over a sliding window ({@link SIM_CLOCK_CADENCE_WINDOW_MS})
 * and reports them with {@link SimClockSource.wakeCadence}; `held` is false when
 * the browser does not deliver the asked interval in a hidden/minimized tab.
 * The loop keeps its step RATE regardless (more steps per block).
 *
 * Hot path: check generation and age, then fan out over a copy-on-write array.
 * Old messages only update preallocated counters; they never enter a loop block.
 */

import { getConnectPerformance, subscribeConnectPerformance } from '../hmi/connect-performance';
import { reportProblem } from '../hmi/problems-store';

import type { SimClockWorkerCommand } from './rv-sim-clock-worker';

/** Default worker wake interval in ms (~62.5 wake-ups/s, measured in the spike). */
export const SIM_CLOCK_WAKE_MS = 16;

/** Smallest wake interval in ms a subscriber may ask for (mirrors the worker's floor). */
export const SIM_CLOCK_MIN_WAKE_MS = 1;

/** Sliding window in ms over which a source measures its achieved wake rate. */
export const SIM_CLOCK_CADENCE_WINDOW_MS = 1000;

/** Minimum measured span in ms before an achieved rate is reported (warm-up). */
export const SIM_CLOCK_CADENCE_MIN_SPAN_MS = 500;

/** The asked cadence counts as held while the achieved rate reaches this share of it. */
export const SIM_CLOCK_CADENCE_HELD_RATIO = 0.8;

/** Wake timestamps kept per source: covers one window at up to 1024 wakes/s. */
const WAKE_RING_SIZE = 1024;

/** Age limit: 2.5 worker intervals, never less than 10 ms. */
export const SIM_CLOCK_STALE_MIN_MS = 10;
export const SIM_CLOCK_STALE_INTERVALS = 2.5;
export const SIM_CLOCK_CONNECT_INTERVAL_MS = 4;
export const SIM_CLOCK_CONNECT_WATCHDOG_MS = 3 * SIM_CLOCK_CONNECT_INTERVAL_MS;

/** Measured cadence of a clock source (plan-2360 Phase 1, read by `sim.clockStatus`). */
export interface SimClockCadence {
  /** Wake interval in ms this source asked for. */
  intervalMs: number;
  /** Wake-ups per second received over the sliding window; null while warming up or stopped. */
  achievedHz: number | null;
  /** False when the browser does not deliver the asked interval; null while unknown. */
  held: boolean | null;
}

/** A background clock the {@link SimulationLoop} starts and stops with itself. */
export interface SimClockSource {
  readonly source?: 'worker' | 'connect-tick';
  /** Only the Realtime main viewer opts in; embed/hybrid subscriptions stay on the timer. */
  setConnectTickEnabled?(enabled: boolean): void;
  /** Begin delivering ticks (idempotent). */
  start(): void;
  /** Stop delivering ticks; ticks already queued are discarded (idempotent). */
  stop(): void;
  /** Stop for good; `start()` is a no-op afterwards (idempotent). */
  dispose(): void;
  /** True while ticks are delivered. */
  readonly running: boolean;
  readonly state?: 'running' | 'failed' | 'stopped';
  /** plan-2360: ask for a wake interval in ms (`null` = the hub default). Applies at
   *  once while running, otherwise on the next start. */
  setIntervalMs?(ms: number | null): void;
  /** plan-2360: asked interval and the cadence actually received. */
  wakeCadence?(): SimClockCadence;
  /** Current-generation ticks discarded as too old (page-wide worker). */
  readonly staleTicksDropped?: number;
  /** Fraction discarded in the last second, independent of subscriber cadence. */
  staleTickRatio?(): number;
}

function normalizeWakeMs(ms: number): number {
  return Number.isFinite(ms) && ms >= SIM_CLOCK_MIN_WAKE_MS ? ms : SIM_CLOCK_MIN_WAKE_MS;
}

/** One subscription of the hub: mutable cadence state, replaced only on (un)subscribe. */
interface HubEntry {
  connectTick: boolean;
  readonly fn: (nowMs: number) => void;
  intervalMs: number;
  /** Hub time (ms) the next wake-up is due: carried forward by one interval per wake,
   *  so an early delivery inside the tolerance never shifts the long-term raster. */
  dueMs: number;
}

/** The part of a `Worker` the hub uses (test seam). */
export interface SimClockWorkerPort {
  postMessage(message: SimClockWorkerCommand): void;
  terminate(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

/** Creates the worker; returns `null` when the environment has none. May throw (CSP). */
export type SimClockWorkerFactory = () => SimClockWorkerPort | null;

/** Text of the one warning logged when the background clock is unavailable. */
export function simClockUnavailableMessage(reason: string): string {
  return `[sim-clock] Background simulation clock unavailable (${reason}). `
    + 'The simulation pauses while the tab is hidden or the window is covered, as before.';
}

function describeError(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string'
    && (err as { message: string }).message) {
    return (err as { message: string }).message;
  }
  if (typeof err === 'string' && err) return err;
  return 'worker failed to start';
}

export class SimClockHub {
  private connectActive = false;
  private connectSeq: number | null = null;
  private connectWatchdog: ReturnType<typeof setTimeout> | null = null;
  private readonly checkConnectTick = () => {
    const remaining = SIM_CLOCK_CONNECT_WATCHDOG_MS - (this.now() - this.connectLastAt);
    if (remaining <= 0) this.resetConnectTick();
    else this.connectWatchdog = setTimeout(this.checkConnectTick, remaining);
  };
  private connectLastAt = -Infinity;
  private listeners: readonly HubEntry[] = [];
  private worker: SimClockWorkerPort | null = null;
  private gen = 0;
  private _failure: string | null = null;
  private disposed = false;
  /** Interval the running worker was started with (0 = no worker). */
  private _workerIntervalMs = 0;
  private _staleTicksDropped = 0;
  // Millisecond buckets count bursts of any size without a per-message allocation
  // or an unbounded queue. A read scans at most 1000 slots, only on observation.
  private readonly tickTimes = new Float64Array(SIM_CLOCK_CADENCE_WINDOW_MS).fill(-Infinity);
  private readonly receivedTicks = new Float64Array(SIM_CLOCK_CADENCE_WINDOW_MS);
  private readonly droppedTicks = new Float64Array(SIM_CLOCK_CADENCE_WINDOW_MS);

  constructor(
    private readonly createWorker: SimClockWorkerFactory,
    private readonly wakeMs: number = SIM_CLOCK_WAKE_MS,
    private readonly warn: (message: string) => void = (detail) => {
      reportProblem({ id: 'sim-clock-worker-unavailable', code: 'sim-clock-worker-unavailable',
        severity: 'warning', title: 'Background simulation clock unavailable', detail });
    },
    /** Main-thread clock in ms (test seam), also used to check source liveness. */
    readonly now: () => number = () => performance.now(),
  ) {}

  /** Reason the worker is unavailable, or `null` while it works. */
  get failure(): string | null { return this._failure; }
  /** Number of subscribed sources. */
  get listenerCount(): number { return this.listeners.length; }
  /** True while a worker exists. */
  get workerAlive(): boolean { return this.worker !== null; }
  /** Interval a subscription gets when it asks for none (ms). */
  get defaultIntervalMs(): number { return this.wakeMs; }
  /** Interval the worker runs at right now (the smallest asked for); 0 without a worker. */
  get workerIntervalMs(): number { return this.worker ? this._workerIntervalMs : 0; }
  get staleTicksDropped(): number { return this._staleTicksDropped; }
  get connectTickActive(): boolean {
    if (this.connectActive && this.now() - this.connectLastAt >= SIM_CLOCK_CONNECT_WATCHDOG_MS) this.resetConnectTick();
    return this.connectActive;
  }

  /** A stream change/disable invalidates seq and returns eligible listeners to the timer. */
  resetConnectTick(): void {
    if (this.connectWatchdog !== null) clearTimeout(this.connectWatchdog);
    this.connectWatchdog = null;
    const wasActive = this.connectActive;
    this.connectActive = false;
    this.connectSeq = null;
    if (wasActive) this.retune();
  }

  setListenerConnectTick(listener: (nowMs: number) => void, enabled: boolean): void {
    const i = this.indexOf(listener);
    if (i < 0 || this.listeners[i].connectTick === enabled) return;
    this.listeners[i].connectTick = enabled;
    this.retune();
  }

  /** Receipt stamps reject host-queue age, never drive integration. Sequence gaps
   * are expected (no backlog); uint wrap is valid, duplicates/older frames are not. */
  receiveConnectTick(seq: number, postedAtMs: number): void {
    if (this.disposed || !this.hasConnectListener()
      || !Number.isInteger(seq) || seq < 0 || seq > 0xffff_ffff || !Number.isFinite(postedAtMs)) return;
    if (this.connectSeq !== null) {
      const distance = (seq - this.connectSeq) >>> 0;
      if (distance === 0 || distance >= 0x8000_0000) return;
    }
    this.connectSeq = seq;
    const now = this.now();
    if (this.recordTick(now, postedAtMs, 4)) return;
    this.connectLastAt = now;
    if (!this.connectActive) {
      this.connectActive = true;
      this.retune();
    }
    if (this.connectWatchdog === null) this.connectWatchdog = setTimeout(this.checkConnectTick, SIM_CLOCK_CONNECT_WATCHDOG_MS);
    this.dispatch(now, 4, true);
  }

  private hasConnectListener(): boolean {
    for (let i = 0; i < this.listeners.length; i++) if (this.listeners[i].connectTick) return true;
    return false;
  }

  staleTickRatio(): number {
    const from = Math.floor(this.now()) - SIM_CLOCK_CADENCE_WINDOW_MS;
    let received = 0, dropped = 0;
    for (let i = 0; i < this.tickTimes.length; i++) {
      if (this.tickTimes[i] <= from) continue;
      received += this.receivedTicks[i];
      dropped += this.droppedTicks[i];
    }
    return received > 0 ? dropped / received : 0;
  }

  /**
   * Add a listener; the first one starts the worker. Returns `false` when the
   * clock is unavailable (failed / disposed) — the caller then keeps today's
   * behaviour. Subscribing the same listener twice is a no-op (use
   * {@link setListenerInterval} to change its interval). `intervalMs` defaults to
   * the hub's interval; the worker runs at the smallest interval subscribed.
   * The listener receives the hub's `now()` in ms.
   */
  subscribe(listener: (nowMs: number) => void, intervalMs: number = this.wakeMs, connectTick = false): boolean {
    if (this.disposed || (this._failure !== null && !connectTick)) return false;
    if (this.indexOf(listener) >= 0) return true;
    const entry: HubEntry = { fn: listener, intervalMs: normalizeWakeMs(intervalMs), dueMs: -Infinity, connectTick };
    this.listeners = [...this.listeners, entry];
    if (!this.worker) {
      if (this._failure !== null) return connectTick;
      if (!this.spawn()) {
        const i = this.listeners.indexOf(entry);
        if (i >= 0 && !connectTick) { const next = this.listeners.slice(); next.splice(i, 1); this.listeners = next; }
        return connectTick;
      }
      return true;
    }
    this.retune();
    return true;
  }

  /** Change the interval of a subscribed listener; the worker follows the new minimum. */
  setListenerInterval(listener: (nowMs: number) => void, intervalMs: number): void {
    const i = this.indexOf(listener);
    if (i < 0) return;
    const ms = normalizeWakeMs(intervalMs);
    const e = this.listeners[i];
    if (e.intervalMs === ms) return;
    e.dueMs += ms - e.intervalMs; // due = last due + NEW interval (no retune may follow)
    e.intervalMs = ms;
    this.retune();
  }

  /** Interval of a subscribed listener in ms, or `null` when it is not subscribed. */
  listenerInterval(listener: (nowMs: number) => void): number | null {
    const i = this.indexOf(listener);
    return i < 0 ? null : this.listeners[i].intervalMs;
  }

  /** Remove a listener; the last one terminates the worker. Unknown listener: no-op. */
  unsubscribe(listener: (nowMs: number) => void): void {
    const i = this.indexOf(listener);
    if (i < 0) return;
    const next = this.listeners.slice();
    next.splice(i, 1);
    this.listeners = next;
    if (!next.some(e => e.connectTick)) this.resetConnectTick();
    if (next.length === 0) this.terminate();
    else this.retune();
  }

  private indexOf(listener: (nowMs: number) => void): number {
    const ls = this.listeners;
    for (let i = 0; i < ls.length; i++) if (ls[i].fn === listener) return i;
    return -1;
  }

  /** Smallest interval subscribed (the hub default without subscribers). */
  private minInterval(): number {
    const ls = this.listeners;
    if (ls.length === 0) return normalizeWakeMs(this.wakeMs);
    let min = Infinity;
    for (let i = 0; i < ls.length; i++) {
      if (this.connectActive && ls[i].connectTick) continue;
      if (ls[i].intervalMs < min) min = ls[i].intervalMs;
    }
    return min === Infinity ? 0 : min;
  }

  /** Restart the running worker at the new minimum interval (new generation: ticks
   *  still queued at the old interval are discarded). No-op when unchanged. */
  private retune(): void {
    const w = this.worker;
    if (!w) return;
    const ms = this.minInterval();
    if (ms === this._workerIntervalMs) return;
    this._workerIntervalMs = ms;
    const gen = ++this.gen;
    try {
      w.postMessage(ms === 0 ? { type: 'stop' } : { type: 'start', intervalMs: ms, gen });
    } catch (err) {
      this.fail(describeError(err));
    }
  }

  /** Terminate the worker and refuse further subscriptions (idempotent). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners = [];
    this.resetConnectTick();
    this.terminate();
  }

  private spawn(): boolean {
    let worker: SimClockWorkerPort | null;
    try {
      worker = this.createWorker();
    } catch (err) {
      this.fail(describeError(err));
      return false;
    }
    if (!worker) {
      this.fail('Web Workers are not available');
      return false;
    }
    this.worker = worker;
    const gen = ++this.gen;
    worker.onmessage = (ev) => this.handleTick(ev.data);
    worker.onerror = (ev) => this.fail(describeError(ev));
    const ms = this.minInterval();
    this._workerIntervalMs = ms;
    try {
      worker.postMessage({ type: 'start', intervalMs: ms, gen });
    } catch (err) {
      this.fail(describeError(err));
      return false;
    }
    return true;
  }

  private handleTick(data: unknown): void {
    if (!Array.isArray(data) || data.length !== 2 || data[0] !== this.gen || this.worker === null
      || !Number.isFinite(data[1])) return;
    const now = this.now();
    const base = this._workerIntervalMs;
    if (!base || this.recordTick(now, data[1], base)) return;
    // A delayed watchdog may run after this worker event in a hidden tab.
    void this.connectTickActive;
    this.dispatch(now, base, false);
  }

  private recordTick(now: number, postedAtMs: number, base: number): boolean {
    const stale = performance.timeOrigin + now - postedAtMs
      > Math.max(SIM_CLOCK_STALE_MIN_MS, SIM_CLOCK_STALE_INTERVALS * base);
    const at = Math.floor(now);
    const bucket = at % SIM_CLOCK_CADENCE_WINDOW_MS;
    if (this.tickTimes[bucket] !== at) {
      this.tickTimes[bucket] = at;
      this.receivedTicks[bucket] = this.droppedTicks[bucket] = 0;
    }
    this.receivedTicks[bucket]++;
    if (stale) {
      this._staleTicksDropped++;
      this.droppedTicks[bucket]++;
      return true;
    }
    return false;
  }

  private dispatch(now: number, base: number, connect: boolean): void {
    const ls = this.listeners;
    // Half a worker interval of tolerance: a subscriber at 16 ms on a 4 ms worker is
    // woken by the first tick at most 2 ms before its due time. The due time then moves
    // on by one interval from the DUE time, not from the wake (review finding 5: with
    // 4.8 ms ticks the old "since last wake" rule woke a 16 ms subscriber every 14.4 ms).
    // Far behind (stall, first wake): a new raster starts at this wake.
    const tolerance = base * 0.5;
    for (let i = 0; i < ls.length; i++) {
      const e = ls[i];
      if (connect ? !e.connectTick : this.connectActive && e.connectTick) continue;
      if (e.intervalMs > base && now < e.dueMs - tolerance) continue;
      const next = e.dueMs + e.intervalMs;
      e.dueMs = next > now ? next : now + e.intervalMs;
      try {
        e.fn(now);
      } catch (err) {
        // One failing loop must not starve the others (a rendered frame would
        // surface the same error through rAF; keep it visible here too).
        console.error('[sim-clock] tick listener failed', err);
      }
    }
  }

  private fail(reason: string): void {
    if (this._failure !== null) return;
    this._failure = reason;
    this.listeners = this.listeners.filter(e => e.connectTick);
    this.terminate();
    this.warn(simClockUnavailableMessage(reason));
  }

  private terminate(): void {
    const w = this.worker;
    if (!w) return;
    this.worker = null;
    this._workerIntervalMs = 0;
    this.gen++; // anything still queued from this worker is stale now
    w.onmessage = null;
    w.onerror = null;
    try { w.postMessage({ type: 'stop' }); } catch { /* already gone */ }
    try { w.terminate(); } catch { /* already gone */ }
  }
}

/** A {@link SimClockSource} backed by a (shared) {@link SimClockHub}. */
class HubSimClock implements SimClockSource {
  private connectEnabled = false;
  private cadenceSource: 'worker' | 'connect-tick' = 'worker';
  private _running = false;
  private disposed = false;
  private readonly listener: (nowMs: number) => void;
  /** Asked interval in ms; null = the hub default. */
  private _intervalMs: number | null = null;
  /** Ring of the last wake timestamps (ms, hub clock) for the achieved cadence. */
  private readonly wakes = new Float64Array(WAKE_RING_SIZE);
  private wakeHead = 0;
  private wakeCount = 0;
  /** Hub time (ms) the current measurement started (start / interval change). */
  private measureFrom = 0;

  constructor(private readonly hub: SimClockHub, onTick: () => void) {
    this.listener = (nowMs) => {
      if (!this._running) return;
      this.syncCadenceSource();
      this.wakes[this.wakeHead] = nowMs;
      this.wakeHead = (this.wakeHead + 1) % WAKE_RING_SIZE;
      if (this.wakeCount < WAKE_RING_SIZE) this.wakeCount++;
      onTick();
    };
  }

  get running(): boolean { return this._running && (this.hub.workerAlive || this.source === 'connect-tick'); }
  get source(): 'worker' | 'connect-tick' {
    return this.connectEnabled && this.hub.connectTickActive ? 'connect-tick' : 'worker';
  }
  setConnectTickEnabled(enabled: boolean): void {
    if (this.connectEnabled === enabled) return;
    this.connectEnabled = enabled;
    if (this._running) {
      if (this.hub.listenerInterval(this.listener) === null) {
        this._running = this.hub.subscribe(this.listener, this.intervalMs, enabled);
      } else this.hub.setListenerConnectTick(this.listener, enabled);
    }
    this.syncCadenceSource();
  }
  private syncCadenceSource(): void {
    const source = this.source;
    if (source === this.cadenceSource) return;
    this.cadenceSource = source;
    this.resetCadence();
  }
  get staleTicksDropped(): number { return this.hub.staleTicksDropped; }
  staleTickRatio(): number { return this.hub.staleTickRatio(); }
  get state(): 'running' | 'failed' | 'stopped' {
    return this.source === 'connect-tick' && this._running ? 'running'
      : this.hub.failure ? 'failed' : this.running ? 'running' : 'stopped';
  }

  /** The interval this source asks for, in ms. */
  get intervalMs(): number { return normalizeWakeMs(this._intervalMs ?? this.hub.defaultIntervalMs); }

  setIntervalMs(ms: number | null): void {
    const next = ms === null ? null : normalizeWakeMs(ms);
    if (next === this._intervalMs) return;
    this._intervalMs = next;
    this.resetCadence();
    if (this._running) this.hub.setListenerInterval(this.listener, this.intervalMs);
  }

  wakeCadence(): SimClockCadence {
    this.syncCadenceSource();
    const intervalMs = this.intervalMs;
    if (!this.running) return { intervalMs, achievedHz: null, held: null };
    const now = this.hub.now();
    const span = Math.min(SIM_CLOCK_CADENCE_WINDOW_MS, now - this.measureFrom);
    if (!(span >= SIM_CLOCK_CADENCE_MIN_SPAN_MS)) return { intervalMs, achievedHz: null, held: null };
    const from = now - span;
    let count = 0;
    for (let k = 1; k <= this.wakeCount; k++) {
      const t = this.wakes[(this.wakeHead - k + WAKE_RING_SIZE) % WAKE_RING_SIZE];
      if (t < from) break;
      count++;
    }
    const achievedHz = Math.round((count * 1000 / span) * 10) / 10;
    return { intervalMs, achievedHz, held: achievedHz >= SIM_CLOCK_CADENCE_HELD_RATIO * (1000 / intervalMs) };
  }

  private resetCadence(): void {
    this.wakeHead = 0;
    this.wakeCount = 0;
    this.measureFrom = this.hub.now();
  }

  start(): void {
    if (this.disposed || this._running) return;
    this.resetCadence();
    this._running = this.hub.subscribe(this.listener, this.intervalMs, this.connectEnabled);
  }

  stop(): void {
    if (!this._running) return;
    this._running = false;
    this.hub.unsubscribe(this.listener);
  }

  dispose(): void {
    this.stop();
    this.disposed = true;
  }
}

/** Real ES module worker, or `null` when the environment has none (the default factory). */
export function createSimClockWorker(): SimClockWorkerPort | null {
  if (typeof Worker === 'undefined') return null;
  // Literal form on purpose: Vite only bundles `new Worker(new URL('./x.ts',
  // import.meta.url), { type: 'module' })` (same shape as the pick-build and
  // signature workers, which the embed build emits unchanged).
  const worker = new Worker(new URL('./rv-sim-clock-worker.ts', import.meta.url), { type: 'module' });
  return worker as unknown as SimClockWorkerPort;
}

let sharedHub: SimClockHub | null = null;

/** The page-wide hub (one worker for the viewer and every embed). */
export function getSharedSimClockHub(): SimClockHub {
  if (!sharedHub) sharedHub = new SimClockHub(createSimClockWorker);
  return sharedHub;
}

/** Create a clock source on `hub` (default: the shared page hub) that calls `onTick`. */
export function createSimClock(onTick: () => void, hub: SimClockHub = getSharedSimClockHub()): SimClockSource {
  return new HubSimClock(hub, onTick);
}

/** Realtime is loaded only when selected. Read the live level and model rate
 * after loading; changes during the import must never replay stale state.
 * The binding follows subsequent levels itself and is disposed by the viewer.
 */
export function watchSimRealtime(
  host: import('../rv-viewer').RVViewer,
  signal: AbortSignal,
  accept: (binding: import('./rv-sim-realtime').RealtimeBinding) => void,
): void {
  let loading = false;
  const sync = () => {
    if (signal.aborted || loading || getConnectPerformance().level !== 'Realtime') return;
    loading = true;
    void import('./rv-sim-realtime').then(({ wireSimRealtime }) => {
      if (signal.aborted) return;
      off();
      const stream = () => host.getPlugin<{ id: string; streamConnectionState: string;
        clockTickTransport?: import('../../interfaces/connect-clock-tick').ConnectClockTickChannel | null }>('connect');
      accept(wireSimRealtime(host, () => stream()?.streamConnectionState === 'connected',
        () => stream()?.clockTickTransport ?? null, getSharedSimClockHub()));
    }, err => { loading = false; console.warn('[sim-realtime] module failed to load', err); });
  };
  const off = subscribeConnectPerformance(sync);
  signal.addEventListener('abort', off, { once: true });
  sync();
}
