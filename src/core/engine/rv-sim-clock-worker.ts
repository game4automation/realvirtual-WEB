// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sim-clock-worker — the background wake-up of the simulation loop (plan-2330).
 *
 * A dedicated worker keeps its timers unthrottled while the page is hidden or
 * its window is covered (spike 2026-11-10: 62.5 wake-ups/s over 12 min in a
 * background tab, where `requestAnimationFrame` delivered none and a main-thread
 * `setTimeout` one per minute). Its message wakes the main thread, which keeps
 * the simulation (the scene graph lives there).
 *
 * A tick carries [generation, performance.timeOrigin + performance.now()]. The
 * host uses the stamp ONLY to discard old messages; integration still reads the
 * main thread's own clock (plan-2330). Old generations are discarded as before.
 * The tuple is reused: postMessage synchronously clones its two numbers. There
 * is no application allocation per tick; the receiving structured clone is
 * unavoidable without shared memory. Packing both into one double would bound
 * the generation or lose timestamp precision, so keep the smallest exact tuple.
 *
 * This module imports nothing (plugins rule 2: the engine has no runtime import
 * of the viewer). The host side is `rv-sim-clock.ts`.
 */

/** Host -> worker commands. */
export type SimClockWorkerCommand =
  | { type: 'start'; intervalMs: number; gen: number }
  | { type: 'stop' };

export type SimClockWorkerTick = [gen: number, postedAtMs: number];

/** Timer seam so the command handling can be tested without a worker. */
export interface SimClockWorkerTimers {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

/** Smallest wake interval the worker accepts, in ms. */
export const SIM_CLOCK_MIN_INTERVAL_MS = 1;

/**
 * The worker's command handler, independent of the worker global. `post`
 * sends one tick (a reused tuple; a test port must clone like postMessage).
 */
export function createSimClockWorkerCore(
  post: (tick: SimClockWorkerTick) => void,
  timers: SimClockWorkerTimers,
  now: () => number = () => performance.timeOrigin + performance.now(),
): (command: SimClockWorkerCommand) => void {
  let timer: unknown = null;
  const message: SimClockWorkerTick = [0, 0];
  const tick = (): void => { message[1] = now(); post(message); };
  const clear = (): void => {
    if (timer !== null) { timers.clearInterval(timer); timer = null; }
  };
  return (command) => {
    if (!command || typeof command !== 'object') return;
    if (command.type === 'stop') { clear(); return; }
    if (command.type === 'start') {
      clear();
      message[0] = command.gen;
      const ms = Number.isFinite(command.intervalMs) && command.intervalMs >= SIM_CLOCK_MIN_INTERVAL_MS
        ? command.intervalMs
        : SIM_CLOCK_MIN_INTERVAL_MS;
      timer = timers.setInterval(tick, ms);
    }
  };
}

// Worker global scope (`globalThis` === `self` in a worker; Node has no `self`).
const ctx = globalThis as unknown as {
  onmessage: ((ev: { data: SimClockWorkerCommand }) => void) | null;
  postMessage: (message: SimClockWorkerTick) => void;
};

// Only wire the message pump when this module really IS a worker global:
// importing it from a main-thread test must not hijack `window.onmessage`.
if (
  typeof ctx.postMessage === 'function' &&
  typeof (globalThis as { document?: unknown }).document === 'undefined' &&
  typeof (globalThis as { setInterval?: unknown }).setInterval === 'function'
) {
  const handle = createSimClockWorkerCore(
    (gen) => ctx.postMessage(gen),
    {
      setInterval: (handler, ms) => setInterval(handler, ms),
      clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
    },
  );
  ctx.onmessage = (ev) => handle(ev.data);
}
