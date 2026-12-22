// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { RenderBenchmarkSink } from './rv-render-benchmark';
import type { FrameStats } from './rv-frame-stats';
import type { WebGLRenderer } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { SimulationLoop } from './rv-simulation-loop';

/** Counters complete at the end of the main submission, before plugin and overlay draws. */
export type MainPassStats = Pick<FrameStats, 'scene' | 'reflection' | 'shadow' | 'ao' | 'outline' | 'post'>;

const GPU_TIMER = 'EXT_disjoint_timer_query_webgl2';
const CAPACITY = 2048;
// Allow sparse status polling. Expire even if the viewer stops submitting frames.
const READ_LEASE_MS = 10_000;

export type RenderTimingHost = Pick<SimulationLoop, 'renderTiming'>;
// Keep independent sample cursors valid across idle periods, without retaining a closed viewer.
const recorders = new WeakMap<RenderTimingHost, RVRenderTiming>();

/** Import on demand. Call before the first frame and renew on each read (including readSamples). */
export function activateRenderTiming(loop: RenderTimingHost): RVRenderTiming {
  let timing = recorders.get(loop);
  if (!timing) {
    timing = new RVRenderTiming(loop);
    recorders.set(loop, timing);
  }
  timing.renew();
  return timing;
}

export interface RenderSample {
  seq: number;
  tMs: number;
  cpuMs: number;
  gpuMs: number | null;
}

interface TimerExtension {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

/** One per simulation loop. Sequence zero is the cursor before the first valid frame.
 * A GPU result belongs to the original submission, even if it arrives out of order. */
export class RVRenderTiming {
  private readonly times = new Float64Array(CAPACITY);
  private readonly cpu = new Float64Array(CAPACITY);
  private readonly gpu = new Float64Array(CAPACITY);
  private seq = 0;
  private activationSeq = 0;
  private gl: WebGL2RenderingContext | null = null;
  private ext: TimerExtension | null = null;
  private readonly queries: WebGLQuery[] = [];
  private readonly pending = new Float64Array(4); // valid sequence, or zero when free
  private active = -1;
  private inFrame = false;
  private invalid = false;
  private lost = false;
  benchmark: RenderBenchmarkSink | null = null;
  private lease?: ReturnType<typeof setTimeout>;

  constructor(private readonly loop?: RenderTimingHost) {}

  renew(): void {
    if (!this.loop) return;
    if (this.loop.renderTiming !== this) {
      // A new status window starts empty. F1a cursors can still read retained history.
      this.activationSeq = this.seq;
      this.loop.renderTiming = this;
    }
    clearTimeout(this.lease);
    this.lease = setTimeout(this.expire, READ_LEASE_MS);
  }

  private readonly expire = () => {
    this.lease = undefined;
    if (!this.benchmark) this.dispose();
  };

  onPause(): void {
    this.benchmark?.cancel('Simulation paused');
  }

  finishBenchmark(): void {
    this.benchmark = null;
    if (this.loop?.renderTiming === this && this.lease === undefined) this.dispose();
  }

  /** Copy retained samples in submission order. Readers keep independent cursors. */
  readSamples(sinceSeq: number) {
    this.renew();
    const { times, cpu, gpu, seq: lastSeq } = this.readRing();
    const samples: RenderSample[] = [];
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) sinceSeq = 0;
    const oldest = Math.max(1, lastSeq - times.length + 1);
    for (let seq = Math.max(oldest, sinceSeq + 1); seq <= lastSeq; seq++) {
      const i = seq % times.length;
      samples.push({ seq, tMs: times[i], cpuMs: cpu[i], gpuMs: Number.isNaN(gpu[i]) ? null : gpu[i] });
    }
    return { samples, lastSeq, lastSampleMs: lastSeq ? times[lastSeq % times.length] : null,
      overrun: sinceSeq < oldest - 1 };
  }

  /** Borrow the buffers only for the duration of a synchronous read. */
  readRing() {
    this.poll();
    return { seq: this.seq, activationSeq: this.activationSeq, times: this.times, cpu: this.cpu, gpu: this.gpu, lost: this.lost,
      gpuTimer: this.ext ? GPU_TIMER : 'unavailable' } as const;
  }

  private readonly onLost = () => {
    this.lost = true;
    this.benchmark?.cancel('Graphics context lost');
    this.releaseQueries();
  };

  private readonly onRestored = () => {
    if (!this.lost) return;
    this.lost = false;
    this.createQueries();
  };

  private createQueries(): void {
    const gl = this.gl;
    if (!gl) return;
    this.ext = gl.getExtension(GPU_TIMER);
    if (!this.ext) return;
    for (let i = 0; i < this.pending.length; i++) {
      const q = gl.createQuery();
      if (!q) {
        this.releaseQueries();
        return;
      }
      this.queries.push(q);
    }
  }

  private releaseQueries(): void {
    const gl = this.gl;
    if (gl && this.ext && !gl.isContextLost()) {
      if (this.active >= 0) gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      for (let i = 0; i < this.queries.length; i++) gl.deleteQuery(this.queries[i]);
    }
    this.queries.length = 0;
    this.active = -1;
    this.pending.fill(0);
    this.ext = null;
  }

  dispose(): void {
    if (this.loop?.renderTiming === this) this.loop.renderTiming = null;
    clearTimeout(this.lease);
    this.lease = undefined;
    this.resetContext();
  }

  private resetContext(): void {
    this.benchmark?.cancel('Render loop stopped');
    this.gl?.canvas.removeEventListener('webglcontextlost', this.onLost);
    this.gl?.canvas.removeEventListener('webglcontextrestored', this.onRestored);
    this.releaseQueries();
    this.inFrame = false;
    this.gl = null;
    this.lost = false;
  }

  private poll(): void {
    const gl = this.gl, ext = this.ext;
    if (!gl || !ext || this.active >= 0) return;
    if (gl.isContextLost()) return this.onLost();
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      this.pending.fill(0);
      return;
    }
    for (let i = 0; i < this.pending.length; i++) {
      const seq = this.pending[i];
      if (!seq || !gl.getQueryParameter(this.queries[i], gl.QUERY_RESULT_AVAILABLE)) continue;
      const ns = gl.getQueryParameter(this.queries[i], gl.QUERY_RESULT);
      this.pending[i] = 0;
      if (!Number.isFinite(ns) || ns < 0) continue;
      if (this.seq - seq < CAPACITY) this.gpu[seq % CAPACITY] = ns / 1e6;
      this.benchmark?.recordGpu(seq, ns / 1e6);
    }
  }

  beginMainPass(viewer: Pick<RVViewer, 'renderer' | 'isWebGPU'>): this | null {
    const renderer = viewer.renderer as unknown as WebGLRenderer;
    return this.begin(viewer.isWebGPU ? null : renderer.getContext?.() ?? null) ? this : null;
  }

  /** Open at most one outer query. Nested renders leave the outer measurement alone. */
  begin(gl: WebGLRenderingContext | WebGL2RenderingContext | null): boolean {
    if (this.inFrame) return false;
    this.openQuery(gl && 'createQuery' in gl ? gl : null);
    if (this.loop && this.loop.renderTiming !== this) return false;
    this.inFrame = true;
    this.invalid = false;
    return true;
  }

  invalidate(): void {
    this.invalid = true;
  }

  private openQuery(gl: WebGL2RenderingContext | null): void {
    if (gl !== this.gl) {
      if (this.gl) {
        this.resetContext();
        // Cancelling a benchmark can release the last lease.
        if (this.loop && this.loop.renderTiming !== this) return;
      }
      this.gl = gl;
      gl?.canvas.addEventListener('webglcontextlost', this.onLost);
      gl?.canvas.addEventListener('webglcontextrestored', this.onRestored);
      if (gl?.isContextLost()) return this.onLost();
      this.createQueries();
    }
    this.poll();
    if (!gl || !this.ext || this.active >= 0) return;
    const free = this.pending.indexOf(0);
    if (free < 0) return;
    gl.beginQuery(this.ext.TIME_ELAPSED_EXT, this.queries[free]);
    this.active = free;
  }

  end(startMs: number, endMs: number, valid: boolean, frame: MainPassStats): void {
    this.inFrame = false;
    const slot = this.active;
    if (slot >= 0 && this.ext) {
      this.gl!.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.active = -1;
    }
    if (!this.lost && this.gl?.isContextLost()) this.onLost();
    if (this.loop && this.loop.renderTiming !== this) return;
    const elapsed = endMs - startMs;
    const accepted = valid && !this.invalid && !this.lost && Number.isFinite(elapsed) && elapsed >= 0;
    this.benchmark?.record(endMs, accepted ? elapsed : null, frame);
    if (!accepted) return;
    const index = ++this.seq % CAPACITY;
    this.times[index] = endMs;
    this.cpu[index] = elapsed;
    this.gpu[index] = NaN;
    if (slot >= 0) this.pending[slot] = this.seq;
  }
}
