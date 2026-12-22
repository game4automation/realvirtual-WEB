// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

ensureSimCommandsRegistered();
afterEach(() => commandRegistry.attachViewer(undefined));
it('queries raf, worker, connect-tick and stopped clock status through web_query', async () => {
  let wall = 10;
  const loop = new SimulationLoop({ setAnimationLoop: () => {} });
  loop.wallClock = () => wall;
  const viewer = { loop, modes: { activeMode: 'hmi' } } as unknown as RVViewer;
  commandRegistry.attachViewer(viewer);
  const tools = new McpCommandTools(() => viewer);
  const read = async () => JSON.parse(await tools.webQuery('sim.clockStatus'));
  expect(await read()).toMatchObject({ ok: true, value: {
    source: 'none', targetHz: 60, effectiveHz: 60, ladderIndex: 0, downgradeReason: null, level: 'Low',
  } });
  loop.start();
  try {
    expect(await read()).toMatchObject({ ok: true, value: { source: 'raf', backgroundEnabled: true } });
    wall += 0.12; loop.tickFromClock();
    expect(await read()).toMatchObject({ ok: true, value: { source: 'worker' } });
    loop.setClockSource({ source: 'connect-tick', running: true, start() {}, stop() {}, dispose() {},
      wakeCadence: () => ({ intervalMs: 4, achievedHz: 250, held: true }) });
    wall += 0.12; loop.tickFromClock();
    expect(await read()).toMatchObject({ ok: true, value: {
      source: 'connect-tick', wakeIntervalMs: 4, achievedWakeHz: 250, wakeCadenceHeld: true,
    } });
  } finally { loop.stop(); }
  expect(await read()).toMatchObject({ ok: true, value: { source: 'none', executedStepsPerSecond: 0 } });
  expect(await tools.webQuery('sim.backgroundSimulation.set', JSON.stringify({ enabled: false }))).toContain('not-read-only');
});
