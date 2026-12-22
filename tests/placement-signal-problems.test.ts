// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseIndustrialInterface, type SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { registerSignal } from '../src/core/engine/rv-signal-construction';
import { syncSignalSubtree } from '../src/core/engine/rv-signal-editor-sync';
import { setGlobalSignalTargets } from '../src/core/engine/rv-signal-placement-problems';
import { makeSyncFixture, node, plc, type SyncFixture } from './helpers/signal-sync-fixture';

const collisions = () => getProblems().filter(p => ['signal-name-collision', 'instance-signal-collision'].includes(p.code));
const migrations = () => getProblems().filter(p => p.code === 'placement-signal-scoped');
const descriptors = (names: string[]): SignalDescriptor[] => names.map(name => ({ name, direction: 'output', type: 'bool', initialValue: false }));

class PlacementInterface extends BaseIndustrialInterface {
  readonly id: string;
  readonly protocolName = 'test';
  signals: SignalDescriptor[];
  constructor(names: string[], id = 'placement-test') { super(); this.id = id; this.signals = descriptors(names); }
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> { return this.signals; }
  protected sendSignals(): void {}
}
async function connect(f: SyncFixture, names: string[], id?: string): Promise<PlacementInterface> {
  const iface = new PlacementInterface(names, id);
  iface.onModelLoaded({} as LoadResult, f.viewer);
  await iface.connect({} as InterfaceSettings);
  return iface;
}

for (const on of [false, true]) describe(`placement signal Problems: gate ${on}`, () => {
  beforeEach(() => {
    vi.stubGlobal('__RV_RELEASED_GATES__', on ? ['signals.placementLocal'] : []);
    clearAllProblems();
  });
  afterEach(() => { vi.unstubAllGlobals(); clearAllProblems(); });

  it.each([false, true])('Global=%s determines collision severity regardless of registration order', global => {
    for (const reverse of [false, true]) {
      clearAllProblems();
      makeSyncFixture(root => {
        for (const name of reverse ? ['Q', 'P'] : ['P', 'Q']) {
          node('Start', node(name, root, { LayoutObject: {} }), plc('PLCOutputBool', 'Start', { Global: global }));
        }
      });
      expect(collisions()).toHaveLength(on && !global ? 0 : 1);
      if (collisions().length) expect(collisions()[0].severity).toBe(on && global ? 'error' : 'warning');
    }
  });

  it('leaves ordinary scoped collisions as warnings', () => {
    makeSyncFixture(root => {
      const p = node('P', root, { LayoutObject: {} });
      for (const name of ['A', 'B']) node(name, p, plc('PLCOutputBool', 'Start'));
    });
    expect(collisions()).toHaveLength(1);
    expect(collisions()[0].severity).toBe('warning');
  });

  it.each([false, true])('sees a Global declaration when it was registered first=%s', first => {
    makeSyncFixture(root => {
      for (const global of first ? [true, false] : [false, true]) {
        node(global ? 'Global' : 'Other', root, plc('PLCOutputBool', 'Start', { Global: global }));
      }
    });
    expect(collisions()).toHaveLength(1);
    expect(collisions()[0].severity).toBe(on ? 'error' : 'warning');
  });

  it('checks slash-global collisions with the gate while preserving the legacy exemption without it', async () => {
    const f = makeSyncFixture(root => {
      for (const name of ['P', 'Q']) node('Start', node(name, root, { LayoutObject: {} }), plc('PLCOutputBool', '/Start'));
    });
    expect(collisions()).toHaveLength(on ? 1 : 0);
    if (on) expect(collisions()[0].severity).toBe('warning');
    const iface = await connect(f, [on ? 'Start' : '/Start']);
    try {
      expect(collisions()).toHaveLength(on ? 1 : 0);
      if (on) expect(collisions()[0].severity).toBe('error');
    } finally { iface.dispose(); }
  });

  it('accepts generic global targets before a collision and late, isolated by source and store', () => {
    const build = () => makeSyncFixture(root => {
      for (const name of ['A', 'B']) node(name, root, plc('PLCOutputBool', 'Start'));
    });
    const f = build();
    const a = {}, b = {};
    setGlobalSignalTargets(f.store, a, ['Other']);
    expect(collisions()[0].severity).toBe('warning');
    setGlobalSignalTargets(f.store, a, ['Start']);
    expect(collisions()[0].severity).toBe(on ? 'error' : 'warning');
    setGlobalSignalTargets(f.store, b, ['Start']);
    setGlobalSignalTargets(f.store, a, []);
    expect(collisions()[0].severity).toBe(on ? 'error' : 'warning');
    setGlobalSignalTargets(f.store, b, []);
    expect(collisions()[0].severity).toBe('warning');

    setGlobalSignalTargets(f.store, a, ['Later']);
    for (const name of ['C', 'D']) {
      const n = node(name, f.root, plc('PLCOutputBool', 'Later'));
      const path = `Asset/${name}`;
      f.registry.registerNode(path, n);
      registerSignal(n, 'PLCOutputBool', n.userData.realvirtual.PLCOutputBool, path, f.store, f.registry);
    }
    expect(collisions().find(p => p.id.endsWith(':Later'))?.severity).toBe(on ? 'error' : 'warning');
    clearAllProblems(); build();
    expect(collisions()[0].severity).toBe('warning');
  });

  it('rechecks collisions on late interface connection, rediscovery, disconnect and reconnect', async () => {
    const f = makeSyncFixture(root => { for (const name of ['A', 'B']) node(name, root, plc('PLCOutputBool', 'Start')); });
    expect(collisions()[0].severity).toBe('warning');
    const iface = await connect(f, ['Start']);
    try {
      expect(collisions()[0].severity).toBe(on ? 'error' : 'warning');
      iface.signals = descriptors(['Other']); await iface.rediscover();
      expect(collisions()[0].severity).toBe('warning');
      iface.signals = descriptors(['Start']); await iface.rediscover();
      expect(collisions()[0].severity).toBe(on ? 'error' : 'warning');
      iface.disconnect();
      expect(collisions()[0].severity).toBe('warning');
      await iface.connect({} as InterfaceSettings);
      expect(collisions()[0].severity).toBe(on ? 'error' : 'warning');
    } finally { iface.dispose(); }
  });

  it('names the raw CONNECT symbol and every scoped replacement, then withdraws the notice', async () => {
    const f = makeSyncFixture(root => {
      for (const name of ['Q', 'P']) node('Start', node(name, root, { LayoutObject: {} }), plc('PLCOutputBool', 'Start'));
    });
    expect(migrations()).toEqual([]);
    const iface = await connect(f, ['Start', 'Unknown']);
    try {
      expect(migrations()).toHaveLength(on ? 1 : 0);
      if (on) {
        expect(migrations()[0].detail).toContain('"Start"');
        expect(migrations()[0].detail).toContain('"P.Start", "Q.Start"');
        expect(f.store.getPath('Start')).toBe('__iface__/Start');
      }
      await iface.rediscover();
      expect(migrations()).toHaveLength(on ? 1 : 0);
      iface.signals = descriptors(['Unknown']); await iface.rediscover();
      expect(migrations()).toEqual([]);
    } finally { iface.dispose(); }
  });

  it('rechecks late placements and preserves another connected source on disconnect', async () => {
    const f = makeSyncFixture(() => {});
    const a = await connect(f, ['Start'], 'a'), b = await connect(f, ['Start'], 'b');
    try {
      const p = node('P', f.root, { LayoutObject: {} });
      const signal = node('Start', p, plc('PLCOutputBool', 'Start'));
      f.registry.registerNode('Asset/P', p); f.registry.registerNode('Asset/P/Start', signal);
      syncSignalSubtree(f.viewer, p);
      expect(migrations()).toHaveLength(on ? 1 : 0);
      a.disconnect(); expect(migrations()).toHaveLength(on ? 1 : 0);
      b.disconnect(); expect(migrations()).toEqual([]);
    } finally { a.dispose(); b.dispose(); }
  });

  it('refreshes migration notices when editor changes add or remove a raw model owner', async () => {
    const f = makeSyncFixture(root => node('Start', node('P', root, { LayoutObject: {} }), plc('PLCOutputBool', 'Start')));
    const iface = await connect(f, ['Start']);
    try {
      expect(migrations()).toHaveLength(on ? 1 : 0);
      const raw = node('Raw', f.root, plc('PLCOutputBool', 'Start'));
      f.registry.registerNode('Asset/Raw', raw); syncSignalSubtree(f.viewer, raw);
      expect(migrations()).toEqual([]);
      raw.userData.realvirtual.PLCOutputBool.Name = 'Other'; syncSignalSubtree(f.viewer, raw);
      expect(migrations()).toHaveLength(on ? 1 : 0);
    } finally { iface.dispose(); }
  });

  it.each(['raw', 'global', 'generated', 'slash'])('does not report migration when a %s declaration still carries CONNECT correctly', async kind => {
    const f = makeSyncFixture(root => {
      const p = node('P', root, { LayoutObject: {} });
      node('Local', p, plc('PLCOutputBool', 'Start', { Generated: kind === 'generated' }));
      if (kind === 'raw') node('Raw', root, plc('PLCOutputBool', 'Start'));
      if (kind === 'global') node('Global', p, plc('PLCOutputBool', 'Start', { Global: true }));
      if (kind === 'slash') node('Global', p, plc('PLCOutputBool', '/Start'));
    });
    const iface = await connect(f, [kind === 'generated' && on ? 'P.Start' : 'Start']);
    try { expect(migrations()).toEqual([]); } finally { iface.dispose(); }
  });
});
