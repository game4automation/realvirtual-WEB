// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// LOP #460 (DES gap, 2026-11-20): a Drive TargetSpeed change on a conveyor took effect in
// DES only after sim.reset. The conveyor's transit timer caches the belt speed at setup.
// Now an authored Drive edit re-configures the bound run:
//  - a part that enters AFTER the edit travels at the new speed;
//  - a part already in transit keeps its scheduled arrival (old speed) - documented.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Object3D, Mesh, BoxGeometry } from 'three';
import { DESRunner } from '@rv/plugins/des/des-runner';
import { _resetDesHookCache } from '@rv/plugins/des/des-hook-adapter';
import { resetDESMUCounter } from '@rv/plugins/des/rv-des-mu';
import { ConveyorFlow } from '../../src/behaviors/Conveyor';
import { createSelf, type MaterialFlowSelf, type MU } from '../../src/core/material-flow/material-flow-self';
import { defineMaterialFlow, type MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { _resetMaterialFlowRegistry } from '../../src/core/material-flow/registry';
import { createBindContext, type BindContextHost, type KinematicsSpec } from '../../src/core/behavior-runtime';
import { EventEmitter } from '../../src/core/rv-events';
import { ContextMenuStore } from '../../src/core/hmi/context-menu-store';
import { setFieldForward, setFieldInverse, unsetFieldForward, unsetFieldInverse } from '../../src/core/hmi/scene/rv-scene-field-executors';
import type { RVViewer } from '../../src/core/rv-viewer';

const ConveyorDef = ConveyorFlow as unknown as MaterialFlowDefinition;
type ConvSelf = MaterialFlowSelf<{ timer: { transitTime: number; speed: number } | null }>;

function host(drives: unknown[]): BindContextHost {
  const events = new EventEmitter<Record<string, unknown>>();
  const values = new Map<string, boolean | number>();
  return {
    signalStore: { get: (n: string) => values.get(n), set: (n: string, v: boolean | number) => values.set(n, v), subscribe: () => () => {} } as never,
    on: (e, cb) => events.on(e, cb as never),
    contextMenu: new ContextMenuStore(),
    drives: drives as never,
    registry: null,
    getPlugin: () => undefined,
  };
}

/** 1000 mm belt, Transport Drive at `speed` mm/s, feeding a recording sink. */
function line(speed: number) {
  const runner = new DESRunner({ subMode: 'animated' });
  const consumed: { id: number; t: number }[] = [];
  const sinkDef = defineMaterialFlow<MaterialFlowSelf>({
    type: 'TestSink460', kind: 'sink', schema: {}, continuous: {},
    des: { onAccept(_s, mu) { consumed.push({ id: (mu as MU).id, t: runner.getManager().currentTime }); return true; } },
  });
  const sinkNode = new Object3D(); sinkNode.name = 'Sink';
  let sinkId = -1;
  const sinkSelf = createSelf(createBindContext(sinkNode, host([]), {} as KinematicsSpec).ctx, sinkDef, {
    mode: 'des', scheduler: runner.makeScheduler(sinkDef as MaterialFlowDefinition, () => sinkId),
  });
  const sink = runner.addInstance(sinkDef as MaterialFlowDefinition, sinkSelf, sinkNode);

  const root = new Object3D(); root.name = 'Conveyor';
  const belt = new Mesh(new BoxGeometry(1, 0.1, 0.2)); belt.name = 'Transport-X'; belt.updateMatrixWorld(true); root.add(belt);
  const sensor = new Object3D(); sensor.name = 'Sensor'; root.add(sensor);
  const drive = { name: 'Transport-X', node: belt, TargetSpeed: speed };
  let convId = -1;
  const self = createSelf(createBindContext(root, host([drive]), {} as KinematicsSpec).ctx, ConveyorDef, {
    mode: 'des',
    scheduler: runner.makeScheduler(ConveyorDef, () => convId),
    onTransfer: (mu) => runner.makeTransfer(adapter)(mu),
    canAcceptDownstream: (mu) => adapter.nextComponents.some(c => c.canAccept(mu as never)),
    local: (ConveyorDef.state ?? ConveyorDef.local)?.(),
  });
  const adapter = runner.addInstance(ConveyorDef, self, root, undefined, { desId: 'Conveyor@Conveyor' });
  runner.start([ConveyorDef, sinkDef as MaterialFlowDefinition], { root });
  convId = adapter.entityId; sinkId = sink.entityId;
  adapter.nextComponents = [sink];
  self.signals.set('Flow.Run', true);
  return { runner, adapter, self: self as unknown as ConvSelf, drive, consumed };
}

describe('LOP #460: a Drive speed edit reaches the bound DES run', () => {
  beforeEach(() => { _resetMaterialFlowRegistry(); _resetDesHookCache(); resetDESMUCounter(); });

  it('the next part travels at the new speed, the part in transit keeps its arrival', () => {
    const f = line(200); // 1000 mm @ 200 mm/s = 5 s
    expect(f.self.local.timer!.transitTime).toBeCloseTo(5, 3);
    const first = f.runner.createMU();
    f.adapter.acceptMU(first as never); // enters at t = 0, arrives at t = 5
    f.runner.tick(1.0);

    // The authored edit at t = 1: the drive instance gets the new value, then the run re-configures.
    f.drive.TargetSpeed = 400;
    f.runner.reconfigureFromExtras();
    expect(f.self.local.timer!.transitTime).toBeCloseTo(2.5, 3);

    f.runner.tick(2.0); f.runner.tick(2.0); f.runner.tick(0.5); // past t = 5: the first part has left
    expect(f.consumed).toHaveLength(1);
    expect(f.consumed[0].t).toBeCloseTo(5, 3); // in transit at the edit: old speed (1000 mm / 200 mm/s)

    const second = f.runner.createMU();
    const tIn = f.runner.getManager().currentTime;
    f.adapter.acceptMU(second as never); // enters after the edit: new speed (1000 mm / 400 mm/s)
    f.runner.tick(2.0); f.runner.tick(2.0);
    expect(f.consumed).toHaveLength(2);
    expect(f.consumed[1].t - tIn).toBeCloseTo(2.5, 3); // not 5 s
  });
});

describe('LOP #460: the field executors re-configure DES after a Drive edit', () => {
  const ops = [
    ['setFieldForward', setFieldForward], ['setFieldInverse', setFieldInverse],
    ['unsetFieldForward', unsetFieldForward], ['unsetFieldInverse', unsetFieldInverse],
  ] as const;

  function viewer(spy: () => void): RVViewer {
    return { registry: null, simulationKernel: { desControl: () => ({ reconfigureFromExtras: spy }) }, markRenderDirty() {} } as unknown as RVViewer;
  }
  const op = (componentType: string) => ({ id: 'op1', ts: 0, schemaV: 1, kind: 'setField', nodePath: '/C/Transport-X', componentType, fieldName: 'TargetSpeed', value: 400, prev: 200 });

  it.each(ops)('%s on a Drive field calls reconfigureFromExtras once', async (_name, exec) => {
    const spy = vi.fn();
    await (exec as (o: unknown, c: unknown) => Promise<void>)(op('Drive'), { viewer: viewer(spy) });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a field of an unrelated component does not touch DES', async () => {
    const spy = vi.fn();
    await setFieldForward(op('Sensor') as never, { viewer: viewer(spy) } as never);
    expect(spy).not.toHaveBeenCalled();
  });
});
