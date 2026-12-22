// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { registerSignal } from '../src/core/engine/rv-signal-construction';

describe('legacy mapping direction compatibility', () => {
  it.each(['Bool', 'Int', 'Float'])('refuses text and %s mappings in both directions at runtime', (kind) => {
    for (const reverse of [false, true]) {
      const store = new SignalStore();
      const registry = new NodeRegistry();
      const node = new Object3D(); node.name = 'Target';
      const targetType = reverse ? 'PLCOutputText' : `PLCOutput${kind}`;
      const value = reverse ? '' : kind === 'Bool' ? false : 0;
      const data = { Name: 'Target', Status: { Value: value } };
      node.userData.realvirtual = { [targetType]: data }; new Scene().add(node);
      registry.registerNode('Target', node);
      registerSignal(node, targetType, data, 'Target', store, registry);
      store.register('Source', '__iface__/Source', reverse ? kind === 'Bool' ? true : 42 : '0042', reverse ? `PLCOutput${kind}` : 'PLCOutputText');
      store.registerSignalProvider({ interfaceId: 'plc', signal: 'Source' }, true);
      const manager = new SignalBindingManager(store, registry);
      manager.bind('Target', node, { slot: 'Value', signal: 'Source', interfaceId: 'plc', direction: 'plcOutput', enabled: true });
      manager.tick(0.02);
      expect(manager.getElementState('Target')).toBe('conflict');
      expect(manager.isLive('Target')).toBe(false);
      expect(store.get('Target')).toBe(value);
      manager.dispose();
    }
  });

  it('refuses a text source on a numeric Drive slot', () => {
    const store = new SignalStore();
    const registry = new NodeRegistry();
    const node = new Object3D(); node.name = 'Drive'; node.userData.realvirtual = { Drive_Simple: {} }; new Scene().add(node);
    registry.registerNode('Drive', node);
    registry.register('Drive_Simple', 'Drive', { Forward: 'Drive/Forward', Backward: null, liveControlled: false });
    store.register('Drive.Forward', 'Drive/Forward', false, 'PLCOutputBool');
    store.register('PLC.Text', '__iface__/PLC.Text', 'true', 'PLCOutputText');
    const manager = new SignalBindingManager(store, registry);
    manager.bind('Drive', node, { slot: 'Forward', signal: 'PLC.Text', direction: 'plcOutput', enabled: true });
    manager.tick(0.02);
    expect(manager.getElementState('Drive')).toBe('conflict');
    expect(store.get('Drive.Forward')).toBe(false);
    manager.dispose();
  });

  it('routes from the resolved target role rather than the persisted direction field', () => {
    const store = new SignalStore();
    const registry = new NodeRegistry();
    const node = new Object3D(); node.name = 'Drive'; node.userData.realvirtual = { Drive_Simple: {} }; new Scene().add(node);
    registry.registerNode('Drive', node);
    registry.register('Drive_Simple', 'Drive', { Forward: 'Drive/Forward', Backward: null, liveControlled: false });
    store.register('Drive.Forward', 'Drive/Forward', false, 'PLCOutputBool');
    store.register('PLC.Forward', '__iface__/PLC.Forward', true, 'PLCOutputBool');
    store.registerSignalProvider({ interfaceId: 'plc', signal: 'PLC.Forward' }, true);
    const manager = new SignalBindingManager(store, registry);
    manager.bind('Drive', node, {
      slot: 'Forward', signal: 'PLC.Forward', interfaceId: 'plc',
      direction: 'plcInput', enabled: true,
    });
    manager.tick(0.02);
    expect(manager.isLive('Drive')).toBe(true);
    expect(store.getBool('Drive.Forward')).toBe(true);
  });
});
