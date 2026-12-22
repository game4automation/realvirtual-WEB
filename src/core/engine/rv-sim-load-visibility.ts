// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { reportProblem } from '../hmi/problems-store';
import { debug } from './rv-debug';
import { FRAME_TIME_CLAMP_SECONDS, type SimulationLoop } from './rv-simulation-loop';

/** Visibility transitions invalidate the next sample unless the worker integrates
 * across them (clock driving AND background enabled; plan-2360: a primary clock with
 * the setting off pauses a hidden page). Losing focus alone keeps sampling. A gap is a browser pause only with hidden/freeze evidence in it;
 * a visible main-thread stall (load, bake) is not. Listeners are removed
 * explicitly when `signal` aborts (the embed dispose guard counts them). */
export function wireLoadMeterVisibility(loop: SimulationLoop, doc: Document, signal: AbortSignal): void {
  let hiddenAt = doc.hidden === true ? loop.wallClock() : -Infinity;
  const seen = () => { hiddenAt = loop.wallClock(); };
  const interrupted = () => { seen(); if (!(loop.clockDriving && loop.backgroundClockEnabled)) loop.noteInterruption(); };
  const freeze = () => { seen(); loop.noteBrowserFreeze(); };
  const resume = () => { seen(); loop.noteInterruption(); };
  loop.onBrowserPause = (lost) => {
    if (doc.hidden !== true && hiddenAt < loop.wallClock() - lost - FRAME_TIME_CLAMP_SECONDS - 0.05) {
      return debug('render', `visible stall, ${lost.toFixed(2)} s lost`);
    }
    reportProblem({
      id: 'sim-browser-paused', code: 'sim-browser-paused', severity: 'warning',
      title: 'Simulation paused by the browser',
      detail: `${lost.toFixed(2)} seconds of simulation time were lost. Add an energy saver exception in chrome://settings/performance.`,
    });
  };
  if ((doc as Document & { wasDiscarded?: boolean }).wasDiscarded) reportProblem({
    id: 'sim-browser-discarded', code: 'sim-browser-discarded', severity: 'warning',
    title: 'Simulation page was discarded by the browser',
    detail: 'The previous simulation stopped; lost time is unknown. Add an energy saver exception in chrome://settings/performance.',
  });
  doc.addEventListener('freeze', freeze);
  doc.addEventListener('resume', resume);
  const win = doc.defaultView;
  doc.addEventListener('visibilitychange', interrupted);
  win?.addEventListener('pagehide', interrupted);
  win?.addEventListener('pageshow', interrupted);
  const release = () => {
    loop.onBrowserPause = null;
    doc.removeEventListener('freeze', freeze);
    doc.removeEventListener('resume', resume);
    doc.removeEventListener('visibilitychange', interrupted);
    win?.removeEventListener('pagehide', interrupted);
    win?.removeEventListener('pageshow', interrupted);
  };
  if (signal.aborted) release();
  else signal.addEventListener('abort', release, { once: true });
}
