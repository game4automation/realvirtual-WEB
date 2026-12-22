// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { MainPassStats, RVRenderTiming } from './rv-render-timing';
import { quantiles } from './rv-render-stats';

const PASS_KEYS = ['scene', 'reflection', 'shadow', 'ao', 'outline', 'post'] as const;

/** Independent of the live window. Reserve room up front for up to 1024 submissions/s. */
class RVRenderBenchmark {
  readonly cpu: Float64Array;
  readonly gpu: Float64Array;
  readonly calls = new Float64Array(PASS_KEYS.length);
  readonly tris = new Float64Array(PASS_KEYS.length);
  frames = 0;
  gpuSamples = 0;
  invalidSamples = 0;

  private readonly firstSeq: number;
  private readonly deadline: number;
  readonly cancel: (reason: string) => void;

  constructor(firstSeq: number, durationS: number, cancel: (reason: string) => void) {
    this.firstSeq = firstSeq;
    this.cancel = cancel;
    this.deadline = performance.now() + durationS * 1000;
    this.cpu = new Float64Array(durationS * 1024);
    this.gpu = new Float64Array(this.cpu.length);
  }

  recordGpu(seq: number, ms: number): void {
    if (seq >= this.firstSeq && seq < this.firstSeq + this.frames) this.gpu[this.gpuSamples++] = ms;
  }

  record(endMs: number, cpuMs: number | null, frame: MainPassStats): void {
    if (endMs > this.deadline) return;
    if (cpuMs === null) {
      this.invalidSamples++;
      return;
    }
    if (this.frames === this.cpu.length) return this.cancel('Benchmark sample capacity exceeded');
    this.cpu[this.frames++] = cpuMs;
    for (let i = 0; i < PASS_KEYS.length; i++) {
      const bucket = frame[PASS_KEYS[i]];
      this.calls[i] += Math.max(0, bucket.calls);
      this.tris[i] += Math.max(0, bucket.triangles);
    }
  }

  result() {
    const mean = (i: number) => ({
      calls: this.frames ? this.calls[i] / this.frames : 0,
      tris: this.frames ? this.tris[i] / this.frames : 0,
    });
    return {
      frames: this.frames, invalidSamples: this.invalidSamples,
      cpuMs: quantiles(this.cpu, this.frames, 1),
      gpuMs: quantiles(this.gpu, this.gpuSamples, 1),
      passes: { main: mean(0), mirror: mean(1), shadow: mean(2), ao: mean(3), outline: mean(4), post: mean(5) },
    };
  }
}

/** The frame writer only needs these hooks while a measurement is active. */
export type RenderBenchmarkSink = Pick<RVRenderBenchmark, 'record' | 'recordGpu' | 'cancel'>;
export type RenderBenchmarkResult = ReturnType<RVRenderBenchmark['result']>;

export function runBenchmark(timing: RVRenderTiming, durationS: number): Promise<RenderBenchmarkResult> {
  if (timing.benchmark) return Promise.reject(new Error('Render benchmark already running'));
  const { seq, lost } = timing.readRing();
  if (lost) return Promise.reject(new Error('Graphics context lost'));
  return new Promise((resolve, reject) => {
    const run = new RVRenderBenchmark(seq + 1, durationS, reason => {
      if (timing.benchmark !== run) return;
      clearTimeout(timeout);
      timing.finishBenchmark();
      reject(new Error(reason));
    });
    timing.benchmark = run;
    const timeout = setTimeout(() => {
      timing.readRing(); // Collect ready GPU results. Context loss here also cancels the run.
      if (timing.benchmark !== run) return;
      timing.finishBenchmark();
      resolve(run.result());
    }, durationS * 1000);
  });
}
