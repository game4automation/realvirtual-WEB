// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { createSimCommandDescriptors, SIM_COMMAND_IDS } from '../src/plugins/sim-controller/sim-commands';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { getSimRenderingSettings, setRenderingMode } from '../src/core/sim-rendering-settings-store';
import { renderingLoop } from './helpers/sim-rendering-loop';

afterEach(() => setRenderingMode('full'));

describe('sim.rendering.set', () => {
  it('is a simulation preference reachable by the generic command door, without undo or macro', () => {
    const d = createSimCommandDescriptors().find(d => d.id === 'sim.rendering.set')!;
    expect(SIM_COMMAND_IDS).toContain(d.id);
    expect(d).toMatchObject({ scope: 'none', readOnly: false, macro: false, argsSchema: { mode: 'string' } });
    expect(d.undoLabel).toBeUndefined(); expect(d.mcp).toBeUndefined();
    expect(commandClassOf(d)).toBe('sim');
  });

  it('validates equally for UI and MCP, applies all modes and exposes the mode in clock status', async () => {
    const registry = new CommandRegistry();
    for (const d of createSimCommandDescriptors()) registry.register(d);
    const h = renderingLoop();
    const viewer = h.viewer as unknown as RVViewer;
    try {
      for (const origin of ['ui', 'mcp'] as const) {
        for (const args of [{}, null, { mode: 'OFF' }, { mode: 0 }]) {
          const before = getSimRenderingSettings();
          expect(await registry.execute('sim.rendering.set', args, { viewer, origin }))
            .toMatchObject({ ok: false, kind: 'disabled', reason: 'mode must be full, reduced or off' });
          expect(getSimRenderingSettings()).toBe(before);
        }
        for (const mode of ['reduced', 'off', 'full'] as const) {
          expect(await registry.execute('sim.rendering.set', { mode }, { viewer, origin }))
            .toMatchObject({ ok: true, value: { renderingMode: mode } });
          expect(await registry.execute('sim.clockStatus', {}, { viewer, origin }))
            .toMatchObject({ ok: true, value: { renderingMode: mode } });
        }
      }
    } finally { h.dispose(); }
  });

  it('web_status render/full exposes renderingMode and Off skips its diagnostic draw', () => {
    const source = readFileSync(new URL('../src/plugins/mcp-bridge-plugin.ts', import.meta.url), 'utf8');
    expect(source).toContain('renderingMode: viewer.loop.renderingMode');
    expect(source).toContain('simClock: this.viewer?.loop?.clockStatus');
    expect(source).toContain("if (viewer.loop.renderingMode === 'off') return 'rendering off'");
    const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
    expect(main.indexOf("params.has('rendering')")).toBeLessThan(main.indexOf('await bootViewer(ctx)'));
    expect(main).toContain('if (isRenderingMode(mode)) setRenderingMode(mode)');
  });
});
