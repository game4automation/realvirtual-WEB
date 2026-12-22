// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createSimCommandDescriptors } from '../src/plugins/sim-controller/sim-commands';
import { getSimBackgroundSettings, setKeepSimulatingInBackground } from '../src/core/sim-background-settings-store';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';

it('binds the settings switch to a validated preference command without undo or macros', async () => {
  const source = readFileSync(new URL('../src/core/hmi/settings/SimulationTab.tsx', import.meta.url), 'utf8');
  expect(source).toContain("commandRegistry.execute('sim.backgroundSimulation.set', { enabled }");
  expect(source).not.toContain('setKeepSimulatingInBackground');
  const d = createSimCommandDescriptors().find(d => d.id === 'sim.backgroundSimulation.set')!;
  expect(d.macro).toBe(false); expect(d.undoLabel).toBeUndefined();
  const impl = await d.impl();
  const ctx = {} as CommandContext;
  const args = { enabled: false } as never;
  expect(impl!.enabled(ctx, { enabled: 'false' } as never)).not.toBe(true);
  const previous = getSimBackgroundSettings().keepSimulatingInBackground;
  try {
    await impl!.run(ctx, args);
    expect(getSimBackgroundSettings().keepSimulatingInBackground).toBe(false);
  } finally { setKeepSimulatingInBackground(previous); }
});
