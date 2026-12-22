// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { followerWriteGate, MULTIUSER_WRITER_ID } from '../src/core/engine/rv-follower-flag';

afterEach(() => { vi.restoreAllMocks(); });

function gatedStore() {
  const store = new SignalStore();
  store.register('Cylinder.Home', 'Cylinder/Home', false, 'PLCOutputBool');
  store.register('Tick', 'Tick', 0, 'PLCOutputFloat');
  store.setWriteGate(followerWriteGate);
  return store;
}

const component = (store: SignalStore, id = 'component:Drive_Cylinder:1') => store.createWriter(id, 'component');

/** The runtime tick write that must NEVER be swallowed: rejected, logged, and not counted as an init default. */
let tickWriterSeq = 0;
function expectTickRejected(store: SignalStore, warn: { mock: { calls: unknown[][] } }, countBefore: number) {
  const id = 'component:TickWriter' + (++tickWriterSeq);
  component(store, id).set('Tick', 9);
  expect(store.get('Tick')).toBe(0);
  expect(store.initDefaultWindowOpen()).toBe(false);
  expect(store.initDefaultWriteCount()).toBe(countBefore);
  expect(store.rejectedWriterIds()).toContain(id);
  expect(warn.mock.calls.some(c => String(c[0]).includes(id))).toBe(true);
}

describe('follower boot init defaults: synchronous windows, counted and silent; anything else is rejected and logged', () => {
  it('drops and counts init-window writes of any writer kind without a log line', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = gatedStore();
    store.runInitDefaults(() => {
      component(store).set('Cylinder.Home', true);
      component(store, 'component:BarcodeReader:2').set('Tick', 5);
      component(store, 'component:DropManager').set('Tick', 6);
    });
    expect(store.get('Cylinder.Home')).toBe(false);
    expect(store.get('Tick')).toBe(0);
    expect(store.initDefaultWriteCount()).toBe(3);
    expect(store.initDefaultWriterIds()).toEqual(['component:BarcodeReader:2', 'component:DropManager', 'component:Drive_Cylinder:1'].sort());
    expect(store.rejectedWriterIds()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a tick write after the init window is rejected and logged', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = gatedStore();
    store.runInitDefaults(() => { component(store).set('Cylinder.Home', true); });
    expect(store.initDefaultWriteCount()).toBe(1);
    expectTickRejected(store, warn, 1);
  });

  it('a window never outlives its callback: a failed init (throw) closes it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = gatedStore();
    expect(() => store.runInitDefaults(() => {
      component(store).set('Cylinder.Home', true);
      throw new Error('component init failed');
    })).toThrow('component init failed');
    expect(store.initDefaultWriteCount()).toBe(1);
    expectTickRejected(store, warn, 1);
  });

  it('superseded load: the second load starts while the first is pending; windows never span the gap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = gatedStore();
    store.runInitDefaults(() => { component(store, 'component:A:1').set('Cylinder.Home', true); });
    await Promise.resolve();
    expectTickRejected(store, warn, 1);
    store.runInitDefaults(() => { component(store, 'component:B:1').set('Cylinder.Home', true); });
    expect(store.initDefaultWriteCount()).toBe(2);
    await new Promise(r => setTimeout(r, 0));
    expectTickRejected(store, warn, 2);
  });

  it('overlapping / nested windows are safe (counter): an inner end does not close the outer one', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = gatedStore();
    store.runInitDefaults(() => {
      store.runInitDefaults(() => { component(store, 'component:Inner:1').set('Cylinder.Home', true); });
      expect(store.initDefaultWindowOpen()).toBe(true);
      component(store, 'component:Outer:1').set('Tick', 3);
    });
    expect(store.initDefaultWriteCount()).toBe(2);
    expect(store.rejectedWriterIds()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expectTickRejected(store, warn, 2);
  });

  it('a nested window that throws leaves the outer window open, and the outer end closes it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = gatedStore();
    store.runInitDefaults(() => {
      expect(() => store.runInitDefaults(() => { throw new Error('inner'); })).toThrow('inner');
      expect(store.initDefaultWindowOpen()).toBe(true);
    });
    expect(store.initDefaultWindowOpen()).toBe(false);
    expectTickRejected(store, warn, 0);
  });

  it('clear before any placement is queued: no window is open, the next tick write is rejected and logged', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = gatedStore();
    expect(store.initDefaultWindowOpen()).toBe(false);
    expectTickRejected(store, warn, 0);
  });

  it('stalled placement: the main init ended, the placement never initialises; ticks are rejected, not counted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = gatedStore();
    store.runInitDefaults(() => { component(store, 'component:Main:1').set('Cylinder.Home', true); });
    for (let i = 0; i < 3; i++) {
      await new Promise(r => setTimeout(r, 0));
      expectTickRejected(store, warn, 1);
    }
  });

  it('a promise-returning callback is closed when it returns (no async span)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = gatedStore();
    const pending = store.runInitDefaults(async () => {
      component(store).set('Cylinder.Home', true);
      await Promise.resolve();
      component(store, 'component:TickWriter').set('Tick', 9);
    });
    expect(store.initDefaultWindowOpen()).toBe(false);
    await pending;
    expect(store.initDefaultWriteCount()).toBe(1);
    expect(store.rejectedWriterIds()).toContain('component:TickWriter');
    expect(warn.mock.calls.some(c => String(c[0]).includes('component:TickWriter'))).toBe(true);
  });

  it('the replication writer applies in and after the init window', () => {
    const store = gatedStore();
    store.runInitDefaults(() => {
      store.createWriter(MULTIUSER_WRITER_ID, 'remote').set('Tick', 1);
      expect(store.get('Tick')).toBe(1);
    });
    store.createWriter(MULTIUSER_WRITER_ID, 'remote').set('Tick', 2);
    expect(store.get('Tick')).toBe(2);
    expect(store.initDefaultWriteCount()).toBe(0);
    expect(store.rejectedWriterIds()).toEqual([]);
  });

  it('an ungated store never counts anything', () => {
    const store = new SignalStore();
    store.register('Tick', 'Tick', 0, 'PLCOutputFloat');
    store.runInitDefaults(() => { component(store, 'component:X').set('Tick', 3); });
    expect(store.get('Tick')).toBe(3);
    expect(store.initDefaultWriteCount()).toBe(0);
  });
});
