// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { stampPlacementMarkers } from '../src/core/engine/rv-placement-instancer';
import { RVWebOperatorPanel, WEB_OPERATOR_PANEL_TYPE, WEB_OPERATOR_PANEL_PROBLEM } from '../src/core/engine/rv-web-operator-panel';
import { WebOperatorPanelHost } from '../src/core/engine/rv-web-operator-panel-host';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

const config = {
  version: 1, id: 'station', title: 'Station',
  buttons: [{ label: 'Start', signal: 'Start', capColor: 'green', row: 1, col: 1 }],
  selectors: [], estops: [], stackLight: [], status: [],
  sliders: [{ label: 'Speed', signal: 'Speed', min: 0, max: 10, row: 2, col: 1 }],
  readouts: [{ label: 'Counts', signals: ['Count', '/Line.Count'], row: 3, col: 1 }],
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  clearAllProblems();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(pending = false) {
  const root = new Object3D(); root.name = 'Model';
  const registry = new NodeRegistry(), store = new SignalStore();
  const host = new WebOperatorPanelHost({ registry, signalStore: store,
    ...(pending ? { featureActivity: { pending: true, subscribe: () => () => {} } } : {}) });
  cleanups.push(() => host.dispose());
  const add = (name: string, panel: unknown = config, integrated = false) => {
    const parent = new Object3D(); parent.name = name; root.add(parent);
    if (integrated) parent.userData.realvirtual = { InstanceScope: {}, IntegratedReference: {} };
    else stampPlacementMarkers(parent, name, name, 'Station');
    const node = new Object3D(); node.name = 'Panel'; parent.add(node);
    const component = new RVWebOperatorPanel(node);
    component.Config = JSON.stringify(panel);
    const path = NodeRegistry.computeNodePath(node);
    registry.registerNode(path, node);
    registry.register(WEB_OPERATOR_PANEL_TYPE, path, component);
    return { parent, component };
  };
  return { store, host, add };
}

describe.each([false, true])('operator-panel placement signals (gate %s)', released => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', released ? ['signals.placementLocal'] : []));

  it('binds two identical panels to their own boolean and numeric signals', () => {
    const { store, host, add } = fixture();
    for (const prefix of ['', 'P1.', 'P2.']) {
      store.register(`${prefix}Start`, `PLC/${prefix}Start`, false, 'PLCInputBool');
      store.register(`${prefix}Speed`, `PLC/${prefix}Speed`, 0, 'PLCInputFloat');
      store.register(`${prefix}Count`, `PLC/${prefix}Count`, 0, 'PLCOutputFloat');
    }
    store.register('Line.Count', 'PLC/LineCount', 1, 'PLCOutputFloat');
    store.register('/Line.Count', 'PLC/SlashLineCount', 2, 'PLCOutputFloat');
    const original = JSON.stringify(config);
    const p1 = add('P1'); add('P2'); host.reset();
    const [a, b] = host.entries.map(entry => entry.controller);
    expect(host.entries.map(entry => entry.errors)).toEqual([[], []]);
    expect(a.config).toEqual(config);
    expect(p1.component.Config).toBe(original);
    a.write('Start', true);
    a.writeNumber('Speed', 3);
    expect(store.get('Start')).toBe(!released);
    expect(store.get('P1.Start')).toBe(released);
    expect(store.get('P2.Start')).toBe(false);
    expect(store.get(released ? 'P1.Speed' : 'Speed')).toBe(3);
    expect(a.getSnapshot().values.Start).toBe(true);
    expect(b.getSnapshot().values.Start).toBe(!released);
    expect(b.getSnapshot().numbers.Speed).toBe(released ? 0 : 3);
    store.set(released ? 'P2.Count' : 'Count', 7);
    expect(b.getSnapshot().numbers.Count).toBe(7);
    expect(a.getSnapshot().numbers.Count).toBe(released ? 0 : 7);
    store.set(released ? 'Line.Count' : '/Line.Count', 9);
    expect(a.getSnapshot().numbers['/Line.Count']).toBe(9);
    expect(b.getSnapshot().numbers['/Line.Count']).toBe(9);
    // A held input releases its original binding when the panel is stopped.
    p1.parent.name = 'Renamed';
    a.write('Start', false);
    expect(a.holdInput('Start')).toBe(true);
    expect(a.getSnapshot().held).toEqual({ Start: true });
    a.stop();
    expect(store.get(released ? 'P1.Start' : 'Start')).toBe(false);
  });

  it('uses a leading slash for global checks, reads, writes and subscriptions', () => {
    const { store, host, add } = fixture();
    store.register('Start', 'PLC/Start', false, 'PLCInputBool');
    store.register('/Start', 'PLC/SlashStart', false, 'PLCInputBool');
    store.register('P1.Start', 'PLC/P1Start', false, 'PLCInputBool');
    add('P1', { ...config, sliders: [], readouts: [], buttons: [{ ...config.buttons[0], signal: '/Start' }] });
    host.reset();
    const controller = host.entries[0].controller;
    expect(controller.getSnapshot().ready).toBe(true);
    controller.write('/Start', true);
    expect(store.get('Start')).toBe(released);
    expect(store.get('/Start')).toBe(!released);
    expect(store.get('P1.Start')).toBe(false);
    expect(controller.getSnapshot().values['/Start']).toBe(true);
  });

  it('refuses a missing local signal even when a global namesake exists', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store, host, add } = fixture();
    store.register('Start', 'PLC/Start', false, 'PLCInputBool');
    add('P1', { ...config, sliders: [], readouts: [] }); host.reset();
    const entry = host.entries[0];
    expect(entry.controller.getSnapshot().ready).toBe(!released);
    expect(entry.errors).toEqual(released ? ["buttons[0].signal 'Start' not found in model"] : []);
    expect(getProblems().filter(p => p.code === WEB_OPERATOR_PANEL_PROBLEM)).toHaveLength(released ? 1 : 0);
    entry.controller.write('Start', true);
    expect(store.get('Start')).toBe(!released);
  });

  it('waits for the resolved local key, including inside an integrated placement', () => {
    const { store, host, add } = fixture(true);
    add('P1', { ...config, sliders: [], readouts: [] }, true); host.reset();
    const controller = host.entries[0].controller;
    expect(controller.getSnapshot().pending).toBe(true);
    store.register(released ? 'Start' : 'P1.Start', 'PLC/Wrong', false, 'PLCInputBool');
    expect(controller.getSnapshot().ready).toBe(false);
    store.register(released ? 'P1.Start' : 'Start', 'PLC/Correct', false, 'PLCInputBool');
    expect(controller.getSnapshot().ready).toBe(true);
    expect(host.entries[0].errors).toEqual([]);
    controller.write('Start', true);
    expect(store.get(released ? 'P1.Start' : 'Start')).toBe(true);
    expect(store.get(released ? 'Start' : 'P1.Start')).toBe(false);
  });
});
