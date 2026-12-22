// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2708 F5 — provider lifetime on the real plugin host (plugins 11). */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { contract, runSeamMatrix, SEAM_CASES, type SeamCells, type SeamProfile } from './helpers/seam-harness';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import type { PluginCapabilitiesFacade } from '../src/core/rv-capabilities';

declare module '../src/core/rv-capabilities' {
  interface Capabilities {
    'p2708.seam.a': () => string;
    'p2708.seam.b': () => string;
  }
}

const keys = ['a', 'b'] as const;
function capability(key: string) {
  if (key !== 'a' && key !== 'b') throw new Error(`Unexpected fake key ${key}`);
  return `p2708.seam.${key}` as const;
}

const PROFILE: SeamProfile<PluginCapabilitiesFacade> = {
  seam: 'capabilities',
  setup(host) {
    host.internals.features = new FeatureLoader(host.viewer);
    // Observe both owners through a third context that stays live across their teardown.
    let reader!: PluginCapabilitiesFacade;
    host.install('p2708-reader', (_viewer, context) => { reader = context.capabilities; });
    return reader;
  },
  register(_reader, { context, self }, key) {
    const provide = () => { context.capabilities.provide(capability(key), () => key); };
    provide();
    self.onActivate = provide;
  },
  callPoint() { /* get is synchronous, sampled by held and late. */ },
  held: reader => keys.filter(key => reader.get(capability(key))?.() === key),
  late(reader, key) {
    contract(reader.get(capability(key))?.() === key, `Late provider '${key}' is not immediately usable`);
  },
  async deferredImport(host, reader) {
    const key = capability('a');
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const activate = vi.fn(() => {
      host.install('p2708-late-provider', (_viewer, context) => {
        context.capabilities.provide(key, () => 'a');
      });
    });
    const load = vi.fn(async () => { await gate; return { activate }; });
    host.install('p2708-declarer', viewer => viewer.features.define({
      id: 'p2708-deferred', label: 'Deferred provider', origin: 'community', activation: [], provides: [key], load,
    }));
    const pending = reader.require(key);
    try {
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      host.remove('p2708-declarer');
    } finally { open(); }
    // The feature declaration was withdrawn. The requesting plugin is still live.
    const result = await pending;
    contract(!result.ok && result.kind === 'unavailable', 'Withdrawal did not resolve require as unavailable');
    await vi.waitFor(() => expect(host.viewer.features.hasActivationsInFlight()).toBe(false));
    contract(!activate.mock.calls.length && reader.get(key) === undefined, 'A stale import installed its provider');
  },
};

const CELLS: SeamCells = {
  'two-fakes': 'check',
  'late-registration': 'check',
  'release-on-disable': 'check',
  'release-on-model-clear': { na: 'D6: the service belongs to the installation. Only its model-specific value changes.' },
  'release-on-dispose': 'check',
  order: { na: 'D4: each lookup selects one provider by key. There is no ordered list of callbacks.' },
  'deferred-import': 'check',
};

describe('p2708 seam capabilities', () => {
  let results: Awaited<ReturnType<typeof runSeamMatrix>>;
  beforeAll(async () => { results = await runSeamMatrix(PROFILE, CELLS); }, 60_000);
  it.each(SEAM_CASES)('%s', name => {
    const result = results[name];
    expect(result.status, result.detail).toBe(CELLS[name] === 'check' ? 'ok' : 'na');
  });
});
