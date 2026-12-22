// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVMUDataWriter } from '../src/core/engine/rv-mu-data-writer';
import { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { slotFeedbackValue } from '../src/core/engine/rv-slot-io';
import { isRemoteOwnershipActive, setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { MUDataPlugin } from '../src/features/mu-data.body';
import { muApplierFixture } from './helpers/mu-applier-fixture';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewer } from '../src/core/rv-viewer';
import type { PluginContext } from '../src/core/rv-plugin-context';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  setRemoteOwnershipActive(false); resetProblemsForTests(); vi.restoreAllMocks();
});

function world() {
  setRemoteOwnershipActive(false);
  const scene = new Scene(), root = new Object3D(); root.name = 'Cell'; scene.add(root);
  const registry = new NodeRegistry(); registry.registerNode('Cell', root);
  const signalStore = new SignalStore();
  const events = new EventEmitter<ViewerEvents>();
  const plugin = new MUDataPlugin();
  plugin.init({} as RVViewer, { events, nodes: registry, simulationMode: 'continuous', activeSimulationRunId: null } as unknown as PluginContext);
  cleanups.push(() => plugin.dispose());
  function node(name: string) {
    const n = new Object3D(); n.name = name; root.add(n); registry.registerNode(`Cell/${name}`, n); return n;
  }
  const sensorNode = node('Detector');
  const sensor = new RVSensor(sensorNode, AABB.fromHalfSize(sensorNode, new Vector3(.5, .5, .5)));
  sensor.UseRaycast = false; registry.register('Sensor', 'Cell/Detector', sensor);
  cleanups.push(() => sensor.dispose());
  function signal(name: string, value: boolean | number, type: string) {
    node(name); const path = `Cell/${name}`; signalStore.register(name, path, value, type); return path;
  }
  const trigger = signal('Trigger', false, 'PLCOutputBool');
  const writer = new RVMUDataWriter(node('Writer'));
  Object.assign(writer, { Sensor: sensor, Field: 'Count', Constant: '9', Trigger: trigger });
  const reader = new RVBarcodeReader(node('Reader'));
  Object.assign(reader, { Sensor: sensor, Field: 'Count', ReadTime: .1, Trigger: trigger,
    Busy: signal('Busy', false, 'PLCInputBool'), ReadOK: signal('ReadOK', false, 'PLCInputBool'),
    ReadCount: signal('ReadCount', 0, 'PLCInputInt'), DataInt: signal('DataInt', 0, 'PLCInputInt') });
  const context = { registry, signalStore, events, root, scene } as ComponentContext;
  writer.init(context); reader.init(context);
  const partNode = node('Part'); partNode.updateMatrixWorld(true);
  const part = new RVMovingUnit(partNode, 'source', new Vector3(.05, .05, .05));
  const store = plugin.handle.store;
  store.initialize(part.id, { Fields: [{ Name: 'Count', Type: 'Int', Default: 1, ShowOnLabel: false }] });
  function enter() { sensor.checkOverlap([]); sensor.checkOverlap([part]); }
  function pulse() { signalStore.setByPath(trigger, false); signalStore.setByPath(trigger, true); }
  function tick(dt = .1) { events.emit('simulation-tick-start'); plugin.onFixedUpdatePost(dt); }

  // Same renderer-free applier entry point as multiuser-mirror-spawn.test.ts.
  const source = { isOwner: true }, sink = { isOwner: true };
  const tm = new RVTransportManager();
  tm.sources.push(source as never); tm.sinks.push(sink as never);
  const f = muApplierFixture({ tm, root, store: signalStore, drives: [] });
  const sync = async () => {
    f.mode.enter(); await f.apply(f.sender.snapshot()); await f.apply(f.sender.muSync({ mus: [] }));
  };
  cleanups.push(() => f.dispose());
  return { writer, reader, store, part, enter, pulse, tick, sync, mode: f.mode, source, sink, plugin, context, node };
}

describe('MU data multiuser authority (plan-2328 phase 4)', () => {
  it('blocks both stations after follower authority is established', async () => {
    const h = world();
    expect(h.writer.active).toBe(true); expect(h.reader.active).toBe(true);
    h.enter(); h.pulse(); h.tick();
    expect(h.store.get(h.part.id, 'Count')).toBe(9);
    expect(slotFeedbackValue(h.reader, 'ReadOK')).toBe(true);
    expect(slotFeedbackValue(h.reader, 'ReadCount')).toBe(1);

    await h.sync(); // No drive message is needed to establish follower authority.
    expect(isRemoteOwnershipActive()).toBe(true);
    expect(h.source.isOwner).toBe(false); expect(h.sink.isOwner).toBe(false);
    expect(h.writer.active).toBe(false); expect(h.reader.active).toBe(false);
    h.store.set(h.part.id, 'Count', 3, 'test');
    h.enter(); h.pulse(); h.tick(1);
    expect(h.store.get(h.part.id, 'Count')).toBe(3);
    expect(slotFeedbackValue(h.reader, 'ReadCount')).toBe(1);
  });

  it('also gates newly constructed stations after a model/placement change', async () => {
    const h = world(); await h.sync();
    const writer = new RVMUDataWriter(h.node('LateWriter'));
    Object.assign(writer, { Sensor: h.writer.Sensor, Field: 'Count', Constant: '11' });
    writer.init(h.context);
    const reader = new RVBarcodeReader(h.node('LateReader'));
    Object.assign(reader, { Sensor: h.reader.Sensor, Field: 'Count', TriggerOnEnter: true, ReadTime: 0 });
    reader.init(h.context);
    expect(writer.isOwner).toBe(true); expect(reader.isOwner).toBe(true);
    expect(writer.active).toBe(false); expect(reader.active).toBe(false);
    h.enter(); h.tick();
    expect(h.store.get(h.part.id, 'Count')).toBe(1);
  });

  it('does not complete an in-progress read while following and does not sync local data', async () => {
    const h = world(); h.enter(); h.pulse();
    expect(slotFeedbackValue(h.reader, 'Busy')).toBe(true);
    await h.sync();
    h.store.set(h.part.id, 'Count', 5, 'test');
    h.tick(1); await h.sync();
    expect(slotFeedbackValue(h.reader, 'Busy')).toBe(true);
    expect(slotFeedbackValue(h.reader, 'ReadCount')).toBe(0);
    expect(h.store.get(h.part.id, 'Count')).toBe(5);
  });
});
