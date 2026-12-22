// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D, Vector3 } from 'three';
import { RVPlcRunner } from '@rv-private/plc/rv-plc-runner';
import { AABB } from '../../src/core/engine/rv-aabb';
import { RVSensor } from '../../src/core/engine/rv-sensor';
import { RVMUDataWriter } from '../../src/core/engine/rv-mu-data-writer';
import { RVBarcodeReader } from '../../src/core/engine/rv-barcode-reader';
import type { MUDataField } from '../../src/core/engine/rv-mu-data-types';
import type { SignalValue } from '../../src/interfaces/base-industrial-interface';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import type { PluginContext } from '../../src/core/rv-plugin-context';
import type { RVViewer } from '../../src/core/rv-viewer';
import { MUDataPlugin } from '../../src/features/mu-data.body';
import { conveyorLineFixture } from './conveyor-line-fixture';

export const STRING_SIGNAL_DEMO_PROGRAM = `PROGRAM StringSignalDemo
VAR_EXTERNAL
  PartAtWriter : BOOL;
  Code : STRING(40);
  WriteCode : BOOL;
  ScanCode : STRING(40);
END_VAR
VAR
  n : INT;
  previous : BOOL;
END_VAR
  WriteCode := PartAtWriter AND NOT previous;
  IF WriteCode THEN
    n := n + 1;
    Code := CONCAT('P-', INT_TO_STRING(n));
  END_IF;
  previous := PartAtWriter;
END_PROGRAM`;

export const STRING_SIGNAL_DEMO_DT = 1 / 60;

/**
 * Standalone browser fixture: real Source, transport, sensors, ST sandbox and
 * MU-data runtime. The existing conveyor harness supplies a constant-speed drive
 * in place of a rendered motor; the caller advances fixed simulation ticks and
 * pulses Generate. No external PLC, model asset or CONNECT service is required.
 */
export function stringSignalDemo() {
  const events = new EventEmitter<ViewerEvents>();
  const line = conveyorLineFixture({ sourceSignal: true, events });
  const { context, signalStore } = line;
  const { registry } = context;
  const source = line.lines[0].source;
  const root = source.node.parent!;
  registry.registerNode('Line1', root);
  const fields: MUDataField[] = [
    { Name: 'Barcode', Type: 'Text', Default: '', ShowOnLabel: true },
  ];
  // Source lifecycle hooks initialize each MU from this template declaration.
  source.node.userData.realvirtual = { MUData: { Fields: fields } };

  const plugin = new MUDataPlugin();
  plugin.init({} as RVViewer, {
    events, nodes: registry, simulationMode: 'continuous', activeSimulationRunId: null,
  } as unknown as PluginContext);

  function node(name: string): Object3D {
    const result = new Object3D();
    result.name = name;
    root.add(result);
    registry.registerNode(`Line1/${name}`, result);
    return result;
  }
  function signal(name: string, value: SignalValue, type: string): string {
    node(name);
    const path = `Line1/${name}`;
    signalStore.register(name, path, value, type);
    return path;
  }
  const paths = {
    Code: signal('Code', '', 'PLCOutputText'),
    ScanCode: signal('ScanCode', '', 'PLCInputText'),
    PartAtWriter: signal('PartAtWriter', false, 'PLCInputBool'),
    WriteCode: signal('WriteCode', false, 'PLCOutputBool'),
    Written: signal('Written', false, 'PLCInputBool'),
    ReadOK: signal('ReadOK', false, 'PLCInputBool'),
    NoRead: signal('NoRead', false, 'PLCInputBool'),
    ReadCount: signal('ReadCount', 0, 'PLCInputInt'),
  };
  function sensor(name: string, x: number): RVSensor {
    const detector = node(name);
    detector.position.set(x, 0.1, 0);
    detector.updateMatrixWorld(true);
    const result = new RVSensor(detector, AABB.fromHalfSize(detector, new Vector3(0.15, 0.2, 0.2)));
    result.UseRaycast = false;
    registry.register('Sensor', `Line1/${name}`, result);
    return result;
  }
  const writeSensor = sensor('WriteSensor', 0.5);
  writeSensor.SensorOccupied = paths.PartAtWriter;
  writeSensor.init(context);
  const scanSensor = sensor('ScanSensor', 1.3);
  scanSensor.init(context);

  const writer = new RVMUDataWriter(node('Writer'));
  Object.assign(writer, {
    Sensor: writeSensor, Field: 'Barcode', Source: 'Signal', ValueText: paths.Code,
    TriggerOnEnter: false, Trigger: paths.WriteCode, Written: paths.Written,
  });
  writer.init(context);
  const reader = new RVBarcodeReader(node('Reader'));
  Object.assign(reader, {
    Sensor: scanSensor, Field: 'Barcode', TriggerOnEnter: true, ReadTime: 0.1,
    DataText: paths.ScanCode, ReadOK: paths.ReadOK, NoRead: paths.NoRead, ReadCount: paths.ReadCount,
  });
  reader.init(context);
  const runner = new RVPlcRunner(signalStore, { scanDeadlineMs: 50 });

  return {
    ...line, paths, source, writer, reader, writeSensor, scanSensor, runner,
    data: plugin.handle.store,
    tick() {
      events.emit('simulation-tick-start');
      runner.tick(STRING_SIGNAL_DEMO_DT);
      line.run(STRING_SIGNAL_DEMO_DT);
      plugin.onFixedUpdatePost(STRING_SIGNAL_DEMO_DT);
    },
    dispose() {
      runner.dispose();
      line.dispose();
      plugin.dispose();
      // Sensor.dispose also removes the sensor from the manager.
      writeSensor.dispose();
      scanSensor.dispose();
    },
  };
}
