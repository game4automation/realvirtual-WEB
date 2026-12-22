// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { MUDataStore } from '../src/core/engine/rv-mu-data';
import { SdkBridge, type SdkEnvironment } from '../src/core/sdk/rv-sdk-self';
import { RVScriptHost } from '../src/core/engine/rv-script-host';
import { createSdkComponent } from '../src/core/sdk/rv-component-sdk';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const off of cleanups.splice(0).reverse()) off(); setRemoteOwnershipActive(false); resetProblemsForTests(); });

function world() {
  setRemoteOwnershipActive(false);
  const store = new MUDataStore(); cleanups.push(() => store.clear());
  store.initialize(0, { Fields: [], Data: '{"order":{"items":[]}}' });
  const env: SdkEnvironment = {
    name: 'Script', path: 'Cell/Script', node: new Object3D(),
    scheduler: { in: () => 0, at: () => 0, cancel() {}, now: 0 },
    muData: () => ({ store, active: true }), flow: { mus: () => [{ id: 0 }] },
  };
  return { store, env };
}

describe('MU data script JSON boundary (plan-2396)', () => {
  it.each(['component', 'runtime'])('creates top-level paths in all three host-dispatch spellings with %s declarations', declaration => {
    const { store, env } = world();
    const field = { Name: 'Code', Type: 'Text' as const, Default: 'initial', ShowOnLabel: false };
    store.initialize(0, { Fields: declaration === 'component' ? [field] : [] });
    if (declaration === 'runtime') expect(store.declareField('Code', 'Text', 'initial', 'runtime')).toBe(true);
    const bridge = new SdkBridge(env); cleanups.push(() => bridge.dispose());
    for (const path of ['status', '["status"]', ['status']]) {
      expect(store.delete(0, ['status'])).toBe(path === 'status' ? false : true);
      expect(() => bridge.hostCall('mu.data.set', 0, path, 'ready')).not.toThrow();
      expect(store.get(0, ['status'])).toBe('ready');
      expect(store.get(0, 'Code')).toBe('initial');
    }
  });

  it('copies nested inputs and outputs at the host dispatcher and rejects invalid values atomically', () => {
    const { store, env } = world(); const bridge = new SdkBridge(env); cleanups.push(() => bridge.dispose());
    const input = { items: [{ id: 7 }] };
    bridge.hostCall('mu.data.set', 0, 'order', input); input.items[0].id = 99;
    const output = bridge.hostCall('mu.data.get', 0, 'order') as typeof input; output.items.push({ id: 88 });
    expect(store.get(0, 'order')).toEqual({ items: [{ id: 7 }] });
    for (const value of [{ bad: undefined }, { bad: NaN }, new Date(), [undefined]]) {
      expect(() => bridge.hostCall('mu.data.set', 0, 'order', value)).toThrow();
      expect(store.get(0, 'order')).toEqual({ items: [{ id: 7 }] });
    }
    bridge.setDisplayOnly(true);
    expect(bridge.hostCall('mu.data.has', 0, 'order.items[0].id')).toBe(true);
    expect(() => bridge.hostCall('mu.data.delete', 0, 'order.items[0]')).toThrow('des-frame-hook-write');
    bridge.setDisplayOnly(false);
    expect(bridge.hostCall('mu.data.delete', 0, 'order.items[0]')).toBe(true);
    expect(bridge.hostCall('mu.data.has', 0, 'order.items[0]')).toBe(false);
  });

  it('copies objects and lists across a real QuickJS boundary and exposes get/set/has/delete', async () => {
    const { store, env } = world(); const host = await RVScriptHost.create(); cleanups.push(() => host.dispose());
    const component = createSdkComponent(host, env, `
      function setup(self) {
        var data = self.mus[0].data;
        return {
          write: function () {
            var value = {items: [{id: 7, tags: [null, true]}]};
            data.set('order', value); value.items[0].id = 99; value.items.push({id: 88});
            var read = data.get('order'); read.items[0].tags.push(false);
            return data.has('order.items[0].id');
          },
          read: function () { return data.get('order.items[0]'); },
          remove: function () { return data.delete('order.items[0]'); },
          invalid: function () { data.set('order', {bad: NaN}); },
          unset: function () { data.set('order', {bad: undefined}); },
          getter: function () { data.set('order', {get bad() { throw new Error('getter invoked'); }}); }
        };
      }
    `, { callDeadlineMs: 200 });
    cleanups.push(() => component.dispose()); expect(component.ok).toBe(true);
    expect(component.callHandler('write')).toMatchObject({ ok: true, value: true });
    expect(store.get(0, 'order')).toEqual({ items: [{ id: 7, tags: [null, true] }] });
    component.bridge.setDisplayOnly(true);
    expect(component.callHandler('read')).toMatchObject({ ok: true, value: { id: 7, tags: [null, true] } });
    expect(component.callHandler('remove').ok).toBe(false); component.bridge.setDisplayOnly(false);
    for (const handler of ['invalid', 'unset', 'getter']) {
      const result = component.callHandler(handler); expect(result.ok).toBe(false);
      expect(result.error?.message).toContain('mu-data-value');
      expect(store.get(0, 'order.items[0]')).toEqual({ id: 7, tags: [null, true] });
    }
    expect(component.callHandler('remove')).toMatchObject({ ok: true, value: true });
    expect(store.get(0, 'order.items')).toEqual([]);
  });
});
