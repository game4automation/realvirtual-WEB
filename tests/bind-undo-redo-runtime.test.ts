// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { applyForward, applyInverse } from '../src/core/hmi/scene/rv-scene-executors';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { SetFieldOp } from '../src/core/hmi/scene/rv-scene-edits';
import type { RVViewer } from '../src/core/rv-viewer';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { slotDeclare } from '../src/core/engine/rv-slot-io';
import '../src/core/engine/rv-mu-data-writer';

describe('SignalLinks scene executor runtime sync', () => {
  it('binds, undoes and redoes a text input with the current source level', async () => {
    const root = new Scene();
    const node = new Object3D(); node.name = 'Writer'; root.add(node);
    node.userData.realvirtual = { MUDataWriter: {}, SignalLinks: { Mappings: [] } };
    const registry = new NodeRegistry(); registry.registerNode('Writer', node);
    const store = new SignalStore();
    store.register('PLC.Text', '__iface__/PLC.Text', '0042', 'PLCOutputText');
    store.registerSignalProvider({ interfaceId: 'plc', signal: 'PLC.Text' }, true);
    let input: unknown = 'authored';
    const writer = { ValueText: null };
    slotDeclare(writer, 'ValueText', 'setter', { apply: value => { input = value; } });
    registry.register('MUDataWriter', 'Writer', writer);
    const manager = new SignalBindingManager(store, registry);
    const viewer = { registry, signalBindingManager: manager, markRenderDirty: vi.fn() } as unknown as RVViewer;
    const mappings = [{ kind: 'direct-property', componentPath: '.', slot: 'ValueText',
      signal: 'PLC.Text', interfaceId: 'plc', direction: 'plcOutput', enabled: true }];
    const op: SetFieldOp = { id: 'text-bind', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'Writer',
      componentType: 'SignalLinks', fieldName: 'Mappings', value: mappings, prev: [] };
    await applyForward(op, { viewer }); manager.tick(0.02);
    expect(input).toBe('0042');
    await applyInverse(op, { viewer });
    store.set('PLC.Text', ''); manager.tick(0.02);
    expect(input).toBe('0042');
    await applyForward(op, { viewer }); manager.tick(0.02);
    expect(input).toBe('');
    store.set('PLC.Text', 'P-0042');
    expect(input).toBe('P-0042');
    manager.dispose();
  });
  it('applies and unbinds on forward/inverse without replacing signal references', async () => {
    const root = new Scene();
    const node = new Object3D();
    node.name = 'Machine';
    node.userData.realvirtual = { Conveyor: {}, SignalLinks: { Mappings: [] } };
    root.add(node);
    const registry = new NodeRegistry();
    registry.registerNode('Machine', node);
    const applyMappings = vi.fn();
    const unbindAll = vi.fn();
    const viewer = {
      registry,
      signalBindingManager: { applyMappings, unbindAll },
      markRenderDirty: vi.fn(),
    } as unknown as RVViewer;
    const mappings = [{ slot: 'Flow.Run', signal: 'Run', interfaceId: 'mqtt', direction: 'plcOutput', enabled: true }];
    const op: SetFieldOp = {
      id: 'bind-op', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'Machine',
      componentType: 'SignalLinks', fieldName: 'Mappings', value: mappings, prev: [],
    };

    await applyForward(op, { viewer });
    expect(applyMappings).toHaveBeenCalledWith('Machine', node, mappings);
    expect(node.userData.realvirtual.SignalLinks.Mappings).toEqual(mappings);

    await applyInverse(op, { viewer });
    expect(unbindAll).toHaveBeenCalledWith('Machine');
    expect(node.userData.realvirtual.SignalLinks.Mappings).toEqual([]);
  });
});
