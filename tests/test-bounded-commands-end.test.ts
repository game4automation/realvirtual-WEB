// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { TEST_BOUNDED_COMMANDS } from '../src/core/testing/test-bounded-commands';
import { resetRig } from './helpers/simulation-reset-fixture';
import { abortVariants, proveBounded, PROVEN_COMMANDS, SIM_PROOFS } from './helpers/bounded-command-proof';

afterEach(() => { vi.useRealTimers(); setDriveSpeedOverride(1); });

it('requires an executable proof table entry for every bounded command', () => {
  expect([...PROVEN_COMMANDS].sort()).toEqual([...TEST_BOUNDED_COMMANDS].sort());
});
it('never admits operatorPanel.press as a bounded command', () => {
  expect(TEST_BOUNDED_COMMANDS).not.toContain('operatorPanel.press');
});

it.each(abortVariants(SIM_PROOFS))('$id settles (aborted before dispatch: $before)', async ({ id, before }) => {
  vi.useFakeTimers();
  const h = resetRig();
  const pauses: string[] = [];
  // Same pause-reason facade as the sim command integration harness.
  Object.assign(h.viewer, { simulationPauseReasons: pauses, isSimulationPaused: false,
    setSimulationPaused(reason: string, paused: boolean) {
      const index = pauses.indexOf(reason);
      if (paused && index < 0) pauses.push(reason);
      if (!paused && index >= 0) pauses.splice(index, 1);
      Object.assign(h.viewer, { isSimulationPaused: pauses.length > 0 });
    },
  });
  h.store.register('A', 'A', false, 'PLCInputBool');
  h.store.register('B', 'B', 0, 'PLCInputFloat');
  h.store.register('Text', 'Text', 'old', 'PLCInputText');
  const args: Record<string, unknown> = {
    'sim.playPause': { paused: true }, 'sim.reset': {}, 'sim.speedOverride': { factor: 2 },
    'signal.setBool': { name: 'A', value: true }, 'signal.setFloat': { name: 'B', value: 2 },
    'signal.setText': { name: 'Text', value: 'new' },
  };
  const registry = new CommandRegistry();
  ensureSimCommandsRegistered(registry);
  try {
    await proveBounded(registry, h.viewer, id, args[id], before);
    if (!before) {
      if (id === 'sim.reset') expect(h.viewer.resetCalls).toBe(1);
      if (id === 'sim.playPause') expect(pauses).toHaveLength(1);
      if (id.startsWith('signal.')) {
        const a = args[id] as { name: string; value: unknown };
        expect(h.store.get(a.name)).toBe(a.value);
      }
    }
  } finally { h.dispose(); }
});
