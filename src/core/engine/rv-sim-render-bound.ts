// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { isSimLoadFresh, type SimLoadSnapshot } from './rv-sim-load-meter';

export const RENDER_BOUND_HINT = 'Rendering is holding back the simulation clock. Turn off Reflection or choose Fast to reach real time.';

/** A full second of active sampling with measurable step work. */
export function isStepLoadValid(sample: SimLoadSnapshot, nowMs: number): boolean {
  // The wall clock round-trips through seconds. Allow at most a nanosecond of round-off.
  const aheadMs = sample.sampleAtMs - nowMs;
  if (aheadMs > 0 && aheadMs <= 1e-6) nowMs = sample.sampleAtMs;
  return isSimLoadFresh(sample, nowMs) && (sample.sampleSeconds ?? 0) >= 1
    && sample.meanStepMs > 0 && sample.fixedStepMs > 0 && sample.tickLoadPct > 0;
}

export function setRenderBound(sample: SimLoadSnapshot, active: boolean): void {
  sample.renderBound = active;
  sample.renderHint = active ? RENDER_BOUND_HINT : undefined;
}
