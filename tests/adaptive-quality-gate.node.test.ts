// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { releasedGateIds } from '../scripts/lib/rv-release-gates.mjs';
import {
  ADAPTIVE_QUALITY_FEATURE, ADAPTIVE_QUALITY_GATE, ADAPTIVE_QUALITY_SET_COMMAND, ADAPTIVE_QUALITY_STATUS_COMMAND,
} from '../src/core/adaptive-quality-settings-store';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureViewCommandsRegistered } from '../src/core/hmi/view-commands';
import { visualTabCapableFake } from './helpers/fake-render-viewer';

const gates = JSON.parse(readFileSync('release-gates.json', 'utf8'));
const audiences: [string, boolean][] = [
  ['dev', true], ['beta', true], ['demo', false], ['community', false], ['customer', false],
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('starts visual.adaptiveQuality in development outside the baseline', () => {
  expect(gates.gates[ADAPTIVE_QUALITY_GATE]).toMatchObject({ stage: 'development', since: '2026-12-17' });
  expect(gates.baseline).not.toContain(ADAPTIVE_QUALITY_GATE);
});

it.each(audiences)('%s keeps both descriptors discoverable and gates dispatch before loading', async (audience, open) => {
  const registry = new CommandRegistry();
  ensureViewCommandsRegistered(registry);
  vi.stubGlobal('__RV_RELEASED_GATES__', releasedGateIds(gates, audience));
  for (const id of [ADAPTIVE_QUALITY_SET_COMMAND, ADAPTIVE_QUALITY_STATUS_COMMAND]) {
    const descriptor = registry.get(id)!;
    expect(descriptor.available).toBe(true);
    expect(descriptor.availableNow?.()).toBe(open);
    expect(descriptor.eagerImpl).toBeUndefined();
    if (open) continue;
    const load = vi.spyOn(descriptor, 'impl');
    const args = id === ADAPTIVE_QUALITY_SET_COMMAND ? { enabled: false } : {};
    expect(await registry.execute(id, args, { origin: 'mcp' }))
      .toEqual({ ok: false, kind: 'unavailable', reason: 'development' });
    expect(load).not.toHaveBeenCalled();
  }
});

it.each(audiences)('%s applies the same gate before scene activation and body import', async (audience, open) => {
  vi.stubGlobal('__RV_RELEASED_GATES__', releasedGateIds(gates, audience));
  const { defineAdaptiveQualityFeature } = await import('../src/features/adaptive-quality.register');
  const features = new FeatureLoader(visualTabCapableFake());
  const define = vi.spyOn(features, 'define');
  defineAdaptiveQualityFeature(features);
  const [definition] = define.mock.calls[0];
  expect(definition).toMatchObject({
    id: ADAPTIVE_QUALITY_FEATURE, gate: ADAPTIVE_QUALITY_GATE, origin: 'core',
    activation: ['scene:ready', `command:${ADAPTIVE_QUALITY_SET_COMMAND}`, `command:${ADAPTIVE_QUALITY_STATUS_COMMAND}`],
  });
  const load = vi.spyOn(definition, 'load').mockResolvedValue({ activate() {} });
  expect(features.isDeclared(ADAPTIVE_QUALITY_FEATURE)).toBe(open);
  await features.ensureForTrigger('scene:ready');
  expect(load).toHaveBeenCalledTimes(open ? 1 : 0);
  expect(features.isActive(ADAPTIVE_QUALITY_FEATURE)).toBe(open);
});

it('defaults to on when reading browser storage throws', async () => {
  vi.stubGlobal('localStorage', { getItem() { throw new Error('Storage blocked'); } });
  vi.resetModules();
  const store = await import('../src/core/adaptive-quality-settings-store');
  expect(store.getAdaptiveQualitySettings()).toEqual({ adaptiveQuality: true });
});
