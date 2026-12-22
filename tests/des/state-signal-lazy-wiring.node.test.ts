// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The StateSignal wiring loads lazily (dynamic import of rv-state-signal). A level written between the
 * bind and the end of that import must not be lost: wireValueSignal applies the CURRENT store level at
 * wire time. A level written and cleared before the wiring ends with no override.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { runnerFixture } from './runner-fixture';
import { SignalReapplyRegistry, setActiveSignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { whenStateSignalsWired } from '../../src/core/material-flow/material-flow-self';

afterEach(() => setActiveSignalReapplyRegistry(null));

function setup(initial: string) {
  setActiveSignalReapplyRegistry(new SignalReapplyRegistry());
  const scene = new Scene();
  const node = new Object3D(); node.name = 'Station';
  node.userData.realvirtual = { Station: { ProcessingTime: 5, StateSignal: 'Machine/StateSig' } };
  scene.add(node);
  const store = new SignalStore();
  store.register('StateSig', 'Machine/StateSig', initial);
  const fx = runnerFixture(scene, 42, null, undefined, true, store);
  return { fx, scene, store, station: fx.components[0] };
}
const override = (c: unknown) => (c as { stateOverride: string | null }).stateOverride;

describe('StateSignal written before the lazy wiring has resolved', () => {
  it('a level written synchronously after start is carried once the wiring ends', async () => {
    const { fx, scene, store, station } = setup('');
    fx.runner.start([], { root: scene, host: fx.host });
    store.setByPath('Machine/StateSig', 'Failure');   // the dynamic import has not resolved yet
    expect(override(station)).toBeNull();
    await whenStateSignalsWired();
    expect(override(station)).toBe('Failure');
  });

  it('a level written and cleared before the wiring ends leaves no override', async () => {
    const { fx, scene, store, station } = setup('');
    fx.runner.start([], { root: scene, host: fx.host });
    store.setByPath('Machine/StateSig', 'Failure');
    store.setByPath('Machine/StateSig', '');
    await whenStateSignalsWired();
    expect(override(station)).toBeNull();
  });
});
