// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { MUDataStore } from '../src/core/engine/rv-mu-data';
import { readMUData, writeMUData, hasMUData, deleteMUData, findMUData } from '../src/core/engine/rv-mu-data-doc-access';
import { readMUData as readLegacy, writeMUData as writeLegacy } from '../src/core/engine/rv-mu-data-access';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { installMUDataFacade } from '../src/core/facades/mu-data-facade';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewer } from '../src/core/rv-viewer';
import { SdkBridge, type SdkEnvironment } from '../src/core/sdk/rv-sdk-self';
import { RVScriptHost } from '../src/core/engine/rv-script-host';
import { createSdkComponent } from '../src/core/sdk/rv-component-sdk';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMUDataCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-mu-data-tools';
import { createLocalFlowBackend } from '../src/core/sdk/rv-sdk-flow';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const off of cleanups.splice(0).reverse()) off(); setRemoteOwnershipActive(false); resetProblemsForTests(); });

function world() {
  setRemoteOwnershipActive(false); installMUDataFacade();
  const store = new MUDataStore();
  const offVisitor = store.useLiveVisitor(visit => visit(0));
  cleanups.push(() => { offVisitor(); store.clearModel(); });
  const initialize = (generation: number) => {
    store.track({ id: 0, generation });
    store.initialize(0, { Fields: [{ Name: 'Count', Type: 'Int', Default: 1, ShowOnLabel: false }] });
  };
  initialize(3);
  const handle = { store, active: false, documentsActive: true };
  const viewer = Object.assign(new EventEmitter<ViewerEvents>(), {
    getPlugin: () => ({ handle }), modes: { activeMode: 'hmi' },
  }) as unknown as RVViewer;
  const context = new PluginContextImpl(viewer).forPlugin('identity');
  cleanups.push(() => context.muData?.releaseDeclarations());
  const env: SdkEnvironment = { name: 'Identity', path: 'Cell/Identity', node: new Object3D(), muData: () => handle,
    scheduler: { in: vi.fn(() => 17), at: () => 18, cancel() {}, now: 0 }, flow: { mus: () => [{ id: 0, generation: 3 }] } };
  const bridge = new SdkBridge(env); cleanups.push(() => bridge.dispose());
  return { store, handle, viewer, context, env, bridge, initialize };
}

describe('MU data generation identity', () => {
  it('forwards sensor and sink event generations without looking up legacy references in the current store', () => {
    const w = world(), notify = vi.fn(); w.bridge.setNotifier(notify);
    let sensor!: (occupied: boolean, mu?: { id: number; generation?: number } | null) => void;
    let sink!: (mu: { id: number; generation?: number }) => void;
    w.env.components = {
      sensor: () => ({ occupied: false, subscribe: cb => { sensor = cb; return () => {}; } }),
      sink: () => ({ subscribe: cb => { sink = cb; return () => {}; } }),
    };
    for (const [kind, sub] of [['sensor', 1], ['sink', 2]] as const) {
      const ref = w.bridge.hostCall('comp.resolve', kind, kind) as { c: number };
      w.bridge.hostCall('comp.on', ref.c, sub);
    }
    w.store.retire({ id: 0, generation: 3 }); w.initialize(4);
    for (const mu of [{ id: 0 }, { id: 0, generation: 3 }]) {
      sensor(true, mu); sink(mu);
      expect(notify.mock.calls.at(-2)).toEqual([1, [true, { ...mu, generation: mu.generation, type: '', prop: {} }]]);
      expect(notify.mock.calls.at(-1)).toEqual([2, [{ ...mu, generation: mu.generation, type: '', prop: {} }, null]]);
    }
  });

  it('never adds a generation to old references after ID reuse, and preserves source and grip identities', async () => {
    const w = world(), legacy = { id: 0 }, pinned = { id: 0, generation: 3 };
    const flow = createLocalFlowBackend(); cleanups.push(() => flow.reset());
    expect(flow.accept(pinned)).toMatchObject(pinned);
    expect(flow.mus!()[0]).toMatchObject(pinned);
    w.env.flow = { mus: () => [legacy, pinned], spawn: () => pinned };
    w.env.components = { source: () => ({ spawn: () => pinned }),
      grip: () => ({ pick() {}, place() {}, gripped: [pinned] }) };
    // These values were captured before retirement, but only cross into the VM afterwards.
    w.store.retire(pinned); w.initialize(4);
    expect(w.bridge.hostCall('flow.mus')).toEqual([
      { id: 0, generation: undefined, type: '', prop: {} },
      { id: 0, generation: 3, type: '', prop: {} },
    ]);
    expect(w.bridge.hostCall('spawn')).toMatchObject(pinned);
    const host = await RVScriptHost.create(); cleanups.push(() => host.dispose());
    const component = createSdkComponent(host, w.env, `function setup(self) {
      var refs = self.mus;
      return {
        legacy: function() { self.in(0, 'old', refs[0]); return refs[0].data.get('Count'); },
        pinned: function() { return refs[1].data.get('Count'); },
        source: function() { return self.source('Source').spawn(); },
        grip: function() { return self.grip('Grip').gripped[0]; }
      };
    }`);
    cleanups.push(() => component.dispose()); expect(component.ok).toBe(true);
    expect(component.callHandler('legacy')).toMatchObject({ ok: true, value: 1 });
    const scheduled = vi.mocked(w.env.scheduler.in).mock.calls[0][2];
    expect(scheduled?.generation).toBeUndefined();
    const before = JSON.stringify(w.store.snapshot());
    expect(component.callHandler('pinned')).toMatchObject({ ok: false,
      error: { message: expect.stringContaining('mu-data-stale-handle') } });
    for (const name of ['source', 'grip']) expect(component.callHandler(name))
      .toMatchObject({ ok: true, value: pinned });
    expect(JSON.stringify(w.store.snapshot())).toBe(before);
  });

  it('carries ID zero and its generation through access, find and both change APIs', () => {
    const w = world(), document = vi.fn(), scalar = vi.fn();
    w.store.onDocumentChange(document); w.store.onChange(scalar);
    expect(readMUData(w.handle, 0, 'Count', 3)).toBe(1);
    expect(readLegacy(w.handle, 0, 'Count', 3)).toBe(1);
    writeLegacy(w.handle, 0, 'Count', 2, 'legacy', 3);
    writeMUData(w.handle, 0, 'extra', 4, 'test', 3);
    expect(hasMUData(w.handle, 0, 'extra', 3)).toBe(true);
    expect(findMUData(w.handle, 'extra', 4).matches).toEqual([{ muId: 0, id: 0, generation: 3, value: 4 }]);
    expect(document.mock.calls[0][0]).toMatchObject({ id: 0, generation: 3 });
    expect(scalar.mock.calls[0][4]).toEqual({ id: 0, generation: 3 });
    expect(w.context.muData!.get(0, 'Count', 3)).toBe(2);
    w.context.muData!.set(0, 'Count', 5, 3);
    expect(w.context.muData!.find('Count', 5).matches[0]).toMatchObject({ id: 0, generation: 3 });
    expect(deleteMUData(w.handle, 0, 'extra', 'test', 3)).toBe(true);
    expect(w.bridge.hostCall('mu.data.get', 0, 'Count', null, 3)).toBe(5);
  });

  it('rejects every stale read and mutation before touching a reused slot or its representation', () => {
    const w = world(); w.store.retire({ id: 0, generation: 3 }); w.initialize(4);
    const before = JSON.stringify(w.store.snapshot()), counters = w.store.countersForTests();
    const attempts = [
      () => readMUData(w.handle, 0, 'Count', 3), () => writeMUData(w.handle, 0, 'Count', 9, 'old', 3),
      () => hasMUData(w.handle, 0, 'Count', 3), () => deleteMUData(w.handle, 0, 'Count', 'old', 3),
      () => readLegacy(w.handle, 0, 'Count', 3), () => writeLegacy(w.handle, 0, 'Count', 9, 'old', 3),
      () => w.context.muData!.get(0, 'Count', 3), () => w.context.muData!.set(0, 'Count', 9, 3),
      () => w.context.muData!.has(0, 'Count', 3), () => w.context.muData!.delete(0, 'Count', 3),
      () => w.bridge.hostCall('mu.data.set', 0, 'Count', 9, 3),
    ];
    for (const attempt of attempts) expect(attempt).toThrow('mu-data-stale-handle');
    expect(JSON.stringify(w.store.snapshot())).toBe(before);
    expect(w.store.countersForTests()).toEqual(counters);
    expect(readMUData(w.handle, 0, 'Count')).toBe(1);
    expect(readMUData(w.handle, 0, 'Count', 4)).toBe(1);
  });

  it('pins a real script handle and retains its generation when serializing a scheduled MU', async () => {
    const w = world(), host = await RVScriptHost.create(); cleanups.push(() => host.dispose());
    const component = createSdkComponent(host, w.env, `function setup(self) {
      var mu = self.mus[0];
      return { save: function() { return self.in(0, 'saved', mu); },
        read: function() { return mu.data.get('Count'); },
        write: function() { mu.data.set('Count', 9); } };
    }`);
    cleanups.push(() => component.dispose()); expect(component.ok).toBe(true);
    expect(component.callHandler('read')).toMatchObject({ ok: true, value: 1 });
    expect(component.callHandler('save').ok).toBe(true);
    expect(vi.mocked(w.env.scheduler.in).mock.calls[0][2]).toMatchObject({ id: 0, generation: 3 });
    w.store.retire({ id: 0, generation: 3 }); w.initialize(4);
    const before = JSON.stringify(w.store.snapshot());
    for (const name of ['read', 'write']) {
      const result = component.callHandler(name);
      expect(result.ok).toBe(false); expect(result.error?.message).toContain('mu-data-stale-handle');
    }
    expect(JSON.stringify(w.store.snapshot())).toBe(before);
  });

  it('checks MCP generation after asynchronous feature activation and returns identities', async () => {
    const w = world(), registry = new CommandRegistry(); ensureMUDataCommandsRegistered(registry);
    const features = new FeatureLoader(w.viewer); Object.assign(w.viewer, { features });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    features.define({ id: 'mu-data', label: 'MU data', origin: 'core', activation: [],
      load: async () => { await pending; return { activate() {} }; } });
    const ctx = { viewer: w.viewer, origin: 'mcp' as const };
    const request = registry.execute('mu.data.set', { muId: 0, generation: 3, path: 'Count', valueJson: '8' }, ctx);
    w.store.retire({ id: 0, generation: 3 }); w.initialize(4); release();
    expect(await request).toMatchObject({ ok: false, kind: 'threw', reason: expect.stringContaining('mu-data-stale-handle') });
    expect(readMUData(w.handle, 0, 'Count')).toBe(1);
    expect(await registry.execute('mu.data', { muId: 0, generation: 4, path: 'Count' }, ctx))
      .toMatchObject({ ok: true, value: { id: 0, generation: 4, value: 1 } });
    expect(await registry.execute('mu.data.find', { path: 'Count' }, ctx))
      .toMatchObject({ ok: true, value: { matches: [{ id: 0, generation: 4 }] } });
  });
});
