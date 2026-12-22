// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { activateRenderTiming, type RenderTimingHost, type RVRenderTiming } from './rv-render-timing';

const WINDOW_S = 2;
const MIN_SAMPLES = 10;

export type { RenderSample } from './rv-render-timing';

/** Nearest rank. Only readers and the completed benchmark sort, never the frame writer. */
export function quantiles(values: Float64Array, count: number, minimum: number) {
  const sorted = values.subarray(0, count);
  if (count < minimum) return { p50: null, p95: null, max: null, samples: count };
  sorted.sort();
  return { p50: sorted[Math.ceil(count * 0.5) - 1], p95: sorted[Math.ceil(count * 0.95) - 1],
    max: sorted[count - 1], samples: count };
}

/** Copy retained samples in submission order. Readers keep independent cursors. */
export function readSamples(timing: RVRenderTiming, sinceSeq: number) {
  return timing.readSamples(sinceSeq);
}

export function readWindow(timing: RVRenderTiming, nowMs = performance.now()) {
  const ring = timing.readRing();
  const length = Math.min(ring.seq - ring.activationSeq, ring.times.length);
  const cpu = new Float64Array(length), gpu = new Float64Array(length);
  let nc = 0, ng = 0;
  for (let n = 0; n < length; n++) {
    const i = (ring.seq - n) % ring.times.length;
    if (ring.times[i] < nowMs - WINDOW_S * 1000) break;
    cpu[nc++] = ring.cpu[i];
    if (ring.gpuTimer !== 'unavailable' && !Number.isNaN(ring.gpu[i])) gpu[ng++] = ring.gpu[i];
  }
  return { cpu: quantiles(cpu, nc, MIN_SAMPLES), gpu: quantiles(gpu, ng, MIN_SAMPLES), gpuTimer: ring.gpuTimer };
}

export function readStatus(loop: RenderTimingHost) {
  const { cpu, gpu, gpuTimer } = readWindow(activateRenderTiming(loop));
  if (!cpu.samples) return { active: false } as const;
  return { cpuMsP50: cpu.p50, cpuMsP95: cpu.p95, cpuSamples: cpu.samples,
    gpuMsP95: gpu.p95, gpuSamples: gpu.samples, gpuTimer, windowS: WINDOW_S };
}

export type RenderTimingStatus = ReturnType<typeof readStatus>;

/** Share one timing snapshot across both sections of a detailed web_status response. */
export function withRenderTiming<T extends { simClock: object | null; render: Record<string, unknown> | null }>(
  status: T, loop?: RenderTimingHost,
) {
  if (!loop) return status;
  const timing = readStatus(loop);
  if (status.render) status.render.timing = timing;
  if (status.simClock) Object.assign(status.simClock, { render: timing });
  return status;
}
