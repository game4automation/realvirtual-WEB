// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { WebGLRenderer } from 'three';
import type { RVViewer } from '../rv-viewer';
import { getSimBackgroundSettings, subscribeSimBackgroundSettings } from '../sim-background-settings-store';
import { getSimRenderingSettings, subscribeSimRenderingSettings, REDUCED_FRAME_INTERVAL_S } from '../sim-rendering-settings-store';

/** Loaded before construction, installed synchronously before the first animation tick. */
export function installSimulationSettings(v: RVViewer): void {
  const background = () => {
    v.loop.backgroundClockEnabled = getSimBackgroundSettings().keepSimulatingInBackground;
  };
  background();
  const offBackground = subscribeSimBackgroundSettings(background);
  let release: (() => void) | undefined;
  let xr = !!(v.renderer as unknown as WebGLRenderer).xr?.isPresenting;
  const rendering = () => {
    const mode = getSimRenderingSettings().renderingMode;
    v.loop.renderingMode = mode;
    v.loop.renderingFrameInterval = mode === 'reduced' ? REDUCED_FRAME_INTERVAL_S : 0;
    // Only our own token is released; unrelated owners survive mode and XR changes.
    if (mode === 'off' && !xr) release ??= v.holdRendering('rendering-off');
    else { release?.(); release = undefined; }
    v['_visualSettingsController']?.refreshQuality();
  };
  rendering();
  const offRendering = subscribeSimRenderingSettings(rendering);
  // Remember even a session that starts while the quality module is still in flight.
  const session = (active: boolean) => {
    xr = active;
    const visual = v['_visualSettingsController'];
    if (visual) visual.xr = active;
    rendering();
  };
  const offStart = v.on('xr-session-start', () => session(true));
  const offEnd = v.on('xr-session-end', () => session(false));
  v['_simBackgroundOff'] = () => {
    offBackground(); offRendering(); offStart(); offEnd(); release?.(); release = undefined;
  };

  // The background clock stays lazy (tier-boundary 7). A late import cannot revive
  // a disposed viewer; a failed worker module leaves frame-driven simulation intact.
  void import('../engine/rv-sim-clock').then(({ createSimClock, watchSimRealtime }) => {
    if (v['_domAbort'].signal.aborted) return;
    v['_simClock'] = createSimClock(() => v.loop.tickFromClock());
    v.loop.setClockSource(v['_simClock']);
    watchSimRealtime(v, v['_domAbort'].signal, binding => { v['_simRealtime'] = binding; });
  }, (err: unknown) => {
    console.warn('[sim-clock] background clock module failed to load; the simulation pauses while hidden', err);
  });
}
