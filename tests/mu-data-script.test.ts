// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { MUDataStore } from '../src/core/engine/rv-mu-data';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { SdkBridge, DISPLAY_HOST_OPS, type SdkEnvironment } from '../src/core/sdk/rv-sdk-self';
import { RVScriptHost } from '../src/core/engine/rv-script-host';
import { createSdkComponent } from '../src/core/sdk/rv-component-sdk';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { PROBLEM_CODE_CLASSIFICATION } from './helpers/problem-code-classification';
import { writeMUData as writeLegacyMUData } from '../src/core/engine/rv-mu-data-access';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  setRemoteOwnershipActive(false);
  resetProblemsForTests();
});

function world() {
  setRemoteOwnershipActive(false);
  const store = new MUDataStore(); cleanups.push(() => store.clear());
  store.initialize(42, { Fields: [
    { Name: 'Code', Type: 'Text', Default: 'SN-1', ShowOnLabel: true },
    { Name: 'Count', Type: 'Int', Default: 7, ShowOnLabel: false },
    { Name: 'Weight', Type: 'Float', Default: 2.5, ShowOnLabel: false },
    { Name: 'Accepted', Type: 'Bool', Default: false, ShowOnLabel: false },
  ] });
  const handle = { store, active: true };
  const env: SdkEnvironment = {
    name: 'Script', path: 'Cell/Script', node: new Object3D(),
    scheduler: { in: () => 0, at: () => 0, cancel() {}, now: 0 },
    muData: () => handle,
    flow: { mus: () => [{ id: 42 }] },
  };
  const bridge = new SdkBridge(env); cleanups.push(() => bridge.dispose());
  return { store, handle, env, bridge };
}

describe('MU data scripts (plan-2328 phase 4)', () => {
  it('reads a declared unset field as undefined, rejects an unknown field, and accepts a first typed write', () => {
    const { bridge, store } = world();
    store.initialize(42, { Fields: [{ Name: 'Count', Type: 'Int', ShowOnLabel: true }] });
    expect(bridge.hostCall('mu.data.get', 42, 'Count')).toBeUndefined();
    expect(() => bridge.hostCall('mu.data.get', 42, 'Missing')).toThrow('mu-data-unknown-field');
    expect(() => bridge.hostCall('mu.data.set', 42, 'Count', 'wrong')).toThrow('mu-data-type-mismatch');
    bridge.hostCall('mu.data.set', 42, 'Count', 0);
    expect(bridge.hostCall('mu.data.get', 42, 'Count')).toBe(0);
  });

  it('reads the same typed values in simulation and display-only frame hooks', () => {
    const { bridge } = world();
    expect(DISPLAY_HOST_OPS.has('mu.data.get')).toBe(true);
    expect(DISPLAY_HOST_OPS.has('mu.data.set')).toBe(false);
    for (const displayOnly of [false, true]) {
      bridge.setDisplayOnly(displayOnly);
      for (const [field, value] of [['Code', 'SN-1'], ['Count', 7], ['Weight', 2.5], ['Accepted', false]]) {
        expect(bridge.hostCall('mu.data.get', 42, field)).toBe(value);
      }
    }
  });

  it('writes only outside the frame fence, with script writer attribution', () => {
    const { bridge, store } = world();
    const changes: unknown[][] = [];
    cleanups.push(store.onChange((...args) => changes.push(args)));
    bridge.hostCall('mu.data.set', 42, 'Code', 'SN-2');
    expect(changes).toEqual([[42, 'Code', 'SN-2', 'script:Cell/Script']]);
    bridge.setDisplayOnly(true);
    expect(() => bridge.hostCall('mu.data.set', 42, 'Code', 'blocked'))
      .toThrow(/des-frame-hook-write.*mu\.data\.set.*frame hook/);
    expect(bridge.takeDisplayRefusals()).toEqual(['mu.data.set']);
    expect(store.get(42, 'Code')).toBe('SN-2');
    bridge.setDisplayOnly(false);
    bridge.hostCall('mu.data.set', 42, 'Code', 'SN-3');
    expect(store.get(42, 'Code')).toBe('SN-3');
  });

  it.each([
    ['Count', 1.5], ['Count', '8'], ['Weight', Infinity], ['Weight', NaN],
    ['Accepted', 1], ['Code', 'x'.repeat(257)], ['Code', null],
  ])('keeps store validation for %s = %s without coercion', (field, value) => {
    const { bridge, store } = world();
    const before = store.get(42, field as string);
    expect(() => bridge.hostCall('mu.data.set', 42, field, value)).toThrow('mu-data-type-mismatch');
    expect(store.get(42, field as string)).toBe(before);
    expect(getProblems().map(p => p.code)).toContain('mu-data-type-mismatch');
    expect(PROBLEM_CODE_CLASSIFICATION['mu-data-type-mismatch'].retire).toBe('owner-teardown');
    store.clear();
    expect(getProblems()).toEqual([]);
  });

  it('refuses missing fields and inactive/follower writes explicitly', () => {
    const { bridge, handle } = world();
    expect(() => bridge.hostCall('mu.data.get', 42, 'Missing')).toThrow('mu-data-unknown-field');
    expect(() => writeLegacyMUData(handle, 42, 'Missing', 1, 'script:Cell/Script')).toThrow('mu-data-unknown-field');
    expect(getProblems().map(p => p.code)).toContain('mu-data-unknown-field');
    expect(PROBLEM_CODE_CLASSIFICATION['mu-data-unknown-field'].retire).toBe('owner-teardown');
    handle.active = false;
    expect(() => bridge.hostCall('mu.data.set', 42, 'Count', 8)).toThrow('active continuous simulation');
    handle.active = true; setRemoteOwnershipActive(true);
    expect(() => bridge.hostCall('mu.data.set', 42, 'Count', 8)).toThrow('local ownership');
    expect(bridge.hostCall('mu.data.get', 42, 'Count')).toBe(7);
  });

  it('resolves the feature handle per call and fails explicitly after teardown or MU removal', () => {
    const { env, handle, store } = world();
    let current: typeof handle | null = null;
    env.muData = () => current;
    const bridge = new SdkBridge(env); cleanups.push(() => bridge.dispose());
    expect(() => bridge.hostCall('mu.data.get', 42, 'Code')).toThrow('feature is unavailable');
    current = handle;
    expect(bridge.hostCall('mu.data.get', 42, 'Code')).toBe('SN-1');
    store.delete(42);
    expect(() => bridge.hostCall('mu.data.set', 42, 'Code', 'stale')).toThrow('mu-data-unknown-field');
    current = null;
    expect(() => bridge.hostCall('mu.data.get', 42, 'Code')).toThrow('feature is unavailable');
  });

  it('exposes mu.data.get/set on real guest MU handles', async () => {
    const { env, store } = world();
    const host = await RVScriptHost.create(); cleanups.push(() => host.dispose());
    const component = createSdkComponent(host, env, `
      function setup(self) {
        return {
          read: function () { return self.mus[0].data.get('Code'); },
          write: function () { self.mus[0].data.set('Code', 'guest'); }
        };
      }
    `, { callDeadlineMs: 200 });
    cleanups.push(() => component.dispose());
    expect(component.ok).toBe(true);
    expect(component.callHandler('read')).toMatchObject({ ok: true, value: 'SN-1' });
    component.bridge.setDisplayOnly(true);
    expect(component.callHandler('read')).toMatchObject({ ok: true, value: 'SN-1' });
    const refused = component.callHandler('write');
    expect(refused.ok).toBe(false);
    expect(refused.error?.message).toContain('mu.data.set');
    expect(store.get(42, 'Code')).toBe('SN-1');
    component.bridge.setDisplayOnly(false);
    expect(component.callHandler('write').ok).toBe(true);
    expect(store.get(42, 'Code')).toBe('guest');
  });
});
