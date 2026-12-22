// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D, Scene, Vector3 } from 'three';
import { AABB } from '../../src/core/engine/rv-aabb';
import { RVMovingUnit } from '../../src/core/engine/rv-mu';
import { RVSensor } from '../../src/core/engine/rv-sensor';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import type { MUDataDocumentConfig } from '../../src/core/engine/rv-mu-data-doc-types';
import { RVMUDataWriter } from '../../src/core/engine/rv-mu-data-writer';
import { RVBarcodeReader } from '../../src/core/engine/rv-barcode-reader';
import { MUDataPlugin } from '../../src/features/mu-data.body';
import { PluginContextImpl } from '../../src/core/rv-plugin-context';
import type { RVViewer } from '../../src/core/rv-viewer';
import { SignalBindingManager } from '../../src/core/engine/rv-signal-binding-manager';
import type { SignalMapping } from '../../src/plugins/layout-planner/rv-layout-store';
import { slotCommand, slotFeedbackValue } from '../../src/core/engine/rv-slot-io';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import type { SignalValue } from '../../src/interfaces/base-industrial-interface';

/** Real sensor, store and station slots, with explicit simulation-step control. */
export function muDataPathStation(config: Partial<MUDataDocumentConfig> = {},
  writerConfig: Partial<RVMUDataWriter> = {}, readerConfig: Partial<RVBarcodeReader> = {}) {
  const scene = new Scene(), root = new Object3D(), node = new Object3D(), partNode = new Object3D();
  root.name = 'Cell'; node.name = 'Station'; partNode.name = 'Part';
  scene.add(root); root.add(node, partNode); root.updateMatrixWorld(true);
  const registry = new NodeRegistry();
  registry.registerNode('Cell', root); registry.registerNode('Cell/Station', node);
  const signalStore = new SignalStore();
  const events = new EventEmitter<ViewerEvents>(), reapply = new SignalReapplyRegistry();
  const transportManager = new RVTransportManager();
  const sensor = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(0.5, 0.5, 0.5)));
  sensor.UseRaycast = false; registry.register('Sensor', 'Cell/Station', sensor);
  const part = new RVMovingUnit(partNode, 'source', new Vector3(0.05, 0.05, 0.05));
  const clock = { now: 0 };
  const bindings = new SignalBindingManager(signalStore, registry);
  const viewer = Object.assign(events, { registry, signalStore, signalBindingManager: bindings, transportManager,
    scene, currentModelRoot: root,
    // MUDataPlugin registers its DES run preparation on install; this continuous-only host has no DES runs.
    features: { addRunHook: () => () => {} } }) as unknown as RVViewer;
  Object.defineProperty(viewer, 'simTime', { get: () => clock.now });
  const pluginContext = new PluginContextImpl(viewer).forPlugin('mu-data-runtime');
  const plugin = new MUDataPlugin(); plugin.init(viewer, pluginContext);
  const store = plugin.handle.store;
  store.initialize(part.id, { Fields: [], ...config });
  const context = { registry, signalStore, scene, root, events, reapply, transportManager } as ComponentContext;
  const writer = new RVMUDataWriter(node), reader = new RVBarcodeReader(node);
  Object.assign(writer, { Field: 'value', TriggerOnEnter: false }, writerConfig);
  Object.assign(reader, { Field: 'value', ReadTime: 0 }, readerConfig);
  writer.init(context); reader.init(context);
  node.userData.realvirtual = { Sensor: {}, MUDataWriter: {}, BarcodeReader: {} };
  registry.register('MUDataWriter', 'Cell/Station', writer); registry.register('BarcodeReader', 'Cell/Station', reader);
  const writers = { update: () => events.emit('simulation-tick-start', undefined), reset: () => writer.reset(), clear: () => writer.dispose() };
  const readers = { update: (dt: number) => plugin.onFixedUpdatePost(dt), reset: () => reader.reset(), clear: () => reader.dispose() };
  sensor.checkOverlap([part]);
  function signal(name: string, value: SignalValue, type: string): string {
    const path = `Cell/Signals/${name}`;
    signalStore.register(name, path, value, type);
    return path;
  }
  function pulse(station: object): void {
    slotCommand(station, 'Trigger', false); slotCommand(station, 'Trigger', true);
  }
  let mappings: SignalMapping[] = [];
  function bindText(station: RVMUDataWriter | RVBarcodeReader, limit: number, kind: SignalMapping['sourceKind'] = 'internal') {
    const field = station === writer ? 'ValueText' : 'DataText';
    const name = station === writer ? 'JsonSource' : 'JsonFeedback';
    signal(name, '', station === writer ? 'PLCOutputText' : 'PLCInputText'); signalStore.setTextLimit(name, limit);
    if (kind === 'connect') {
      signalStore.registerSignalProvider({ signal: name, interfaceId: 'test-interface' }, true);
    }
    const address = station === writer ? writer.ValueText : reader.DataText;
    const mapping: SignalMapping = { kind: address ? 'mapped-signal' : station === writer ? 'direct-property' : 'direct-feedback',
      componentPath: '.', componentType: station === writer ? 'MUDataWriter' : 'BarcodeReader', slot: field,
      ...(kind === 'connect' ? { interfaceId: 'test-interface' } : {}),
      sourceKind: kind, signal: name, direction: station === writer ? 'plcOutput' : 'plcInput', enabled: true };
    mappings = [...mappings.filter(item => item.slot !== field), mapping];
    bindings.applyMappings('station', node, mappings);
    return name;
  }
  return { store, signalStore, registry, context, sensor, part, writer, reader, writers, readers, signal, clock,
    bindings, pluginContext, plugin, bindText,
    read: () => pulse(reader),
    write: () => { writers.update(); pulse(writer); },
    feedback: (field: string) => slotFeedbackValue(reader, field),
    written: () => slotFeedbackValue(writer, 'Written'),
    dispose: () => {
      bindings.dispose(); plugin.dispose(); sensor.dispose(); part.dispose(); signalStore.clear();
    },
  };
}
