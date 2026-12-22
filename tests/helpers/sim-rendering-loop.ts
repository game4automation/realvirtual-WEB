// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { SimulationLoop } from '../../src/core/engine/rv-simulation-loop';
import { EventEmitter } from '../../src/core/rv-events';
import type { RVViewer } from '../../src/core/rv-viewer';
import { installSimulationSettings } from '../../src/core/viewer/rv-viewer-simulation-settings';

/** Real loop and preference binding; no GPU or worker required by the node tests. */
export function renderingLoop() {
  let callback: ((ms: number) => void) | null = null;
  const loop = new SimulationLoop({ setAnimationLoop(cb) { callback = cb; } });
  let steps = 0, renders = 0, matrixBlocks = 0;
  const holds = new Set<symbol>();
  const viewer = Object.assign(new EventEmitter(), {
    loop, renderer: {}, _simBackgroundOff: null as (() => void) | null,
    // Prevent asynchronous clock attachment: these tests drive frames themselves.
    _domAbort: { signal: { aborted: true } },
    holdRendering(reason: string) {
      const token = Symbol(reason); holds.add(token);
      return () => { holds.delete(token); };
    },
  });
  installSimulationSettings(viewer as unknown as RVViewer);
  loop.onFixedUpdate = () => { steps++; };
  loop.onRender = () => { renders++; };
  loop.onClockAdvance = () => { matrixBlocks++; };
  loop.start();
  return {
    loop, viewer, holds,
    tick(ms: number) { callback!(ms); },
    get steps() { return steps; }, get renders() { return renders; }, get matrixBlocks() { return matrixBlocks; },
    dispose() { loop.stop(); viewer._simBackgroundOff?.(); },
  };
}
