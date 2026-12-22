// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * signal-reconcile-direction.test.ts — plan-2337 Phase 3: the direction preflight of
 * `signal.reconcile` finds "the model writes a PLC output" BEFORE the first write.
 *
 * The fixture is a miniature of the Laser Welding V2 station with its real signal
 * names: `SIM_MotionEnable` (PLC output) is set by the always-active plant logic
 * `Logic_Plant_Safety`, `SIM_AutoRelease` is a legitimate output of the virtual PLC.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { createSignalWriter, SignalStore } from '../src/core/engine/rv-signal-store';
import type { PlcRuntime, PlcSignalUsage } from '../src/core/plc-control';
import type { ConnectInterface } from '../src/core/hmi/connect-store';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';

/**
 * A REGISTERED schema with one feedback slot (the component writes a PLC input)
 * and one control slot (it reads a PLC output). The references below carry the
 * opposite wire type on purpose: only the schema decides, never the fallback
 * derivation from `ComponentReference.componentType`.
 */
const PROBE = 'Plan2337DirectionProbe';
registerComponentSchema(PROBE, {
  Occupied: { type: 'componentRef', signal: 'PLCInputBool' },
  Start: { type: 'componentRef', signal: 'PLCOutputBool' },
});

const snapshot = vi.hoisted(() => ({ value: { state: 'disconnected', interfaces: [] as unknown[] } }));
vi.mock('../src/core/hmi/connect-state', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-state')>(),
  getConnectSnapshot: () => snapshot.value,
}));

const { collectDirectionPreflight, querySignalReconcile } = await import('../src/plugins/mcp-bridge/rv-mcp-signal-automap-tools');

const SIGNALS: [string, string][] = [
  ['SIM_MotionEnable', 'PLCOutputBool'],
  ['SIM_AutoRelease', 'PLCOutputBool'],
  ['FG05_M_Conveyor', 'PLCOutputBool'],
  ['FG05_Start', 'PLCOutputBool'],
  ['BT_AutoStart', 'PLCInputBool'],
];

/** A node registry over a small Object3D tree — only what the collectors read. */
function fixture() {
  const root = new Object3D(); root.name = 'Station';
  const nodes = new Map<string, Object3D>();
  const add = (path: string, rv: Record<string, unknown>, parent: Object3D = root) => {
    const n = new Object3D(); n.name = path.split('/').pop()!; n.userData.realvirtual = rv; parent.add(n); nodes.set(path, n);
    return n;
  };
  const store = new SignalStore();
  for (const [name, type] of SIGNALS) {
    add(`Signals/${name}`, { [type]: { Name: name } });
    store.register(name, `Signals/${name}`, false, type);
  }
  const safety = add('Logic_Plant_Safety', { LogicStep_ParallelContainer: { Active: 'Always' } });
  add('Logic_Plant_Safety/Enable', { LogicStep_SetSignalBool: { Signal: { type: 'ComponentReference', path: 'Signals/SIM_MotionEnable', componentType: 'PLCOutputBool' } } }, safety);
  // Simulation-only plant logic writes the virtual release — never a finding.
  const sim = add('Logic_Sim_Release', { LogicStep_ParallelContainer: { Active: 'Disconnected' } });
  add('Logic_Sim_Release/Set', { LogicStep_SetSignalBool: { Signal: { type: 'ComponentReference', path: 'Signals/SIM_AutoRelease', componentType: 'PLCOutputBool' } } }, sim);
  // A component whose feedback reference points at a PLC OUTPUT.
  // A component whose schema FEEDBACK slot points at a PLC OUTPUT (the finding), and whose
  // schema CONTROL slot reads a PLC output (legitimate). Wire types deliberately inverted.
  add('FG05/Sensor', { [PROBE]: {
    Occupied: { type: 'ComponentReference', path: 'Signals/FG05_M_Conveyor', componentType: 'PLCOutputBool' },
    Start: { type: 'ComponentReference', path: 'Signals/FG05_Start', componentType: 'PLCInputBool' },
  } });

  const pathOf = new Map([...nodes].map(([p, n]) => [n, p]));
  const registry = {
    getAll: <T,>(type: string) => [...nodes].filter(([, n]) => (n.userData.realvirtual as Record<string, unknown>)[type])
      .map(([path, n]) => ({ path, instance: { signalName: (n.userData.realvirtual as Record<string, { Name?: string }>)[type].Name } as T })),
    getNode: (path: string) => nodes.get(path) ?? null,
    getPathForNode: (n: Object3D) => pathOf.get(n) ?? null,
    forEachNode: (cb: (path: string, node: Object3D) => void) => { for (const [p, n] of nodes) cb(p, n); },
    resolve: (ref: { path?: string }) => ({ signalAddress: ref.path }),
    resolveSignalReference: (path: string) => ({ path, resolved: nodes.has(path), byName: false }),
    readStoredRef: () => ({ status: 'unresolved' }),
  };
  const usages: PlcSignalUsage[] = [
    { programPath: 'PLC/Station', programName: 'Station', signal: 'SIM_AutoRelease', identifier: 'SIM_AutoRelease', line: 41, access: 'write', written: true },
    { programPath: 'PLC/Station', programName: 'Station', signal: 'BT_AutoStart', identifier: 'BT_AutoStart', line: 57, access: 'write', written: true },
    { programPath: 'PLC/Station', programName: 'Station', signal: 'SIM_MotionEnable', identifier: 'SIM_MotionEnable', line: 12, access: 'read' },
  ];
  const plc = { programs: () => [], program: () => null, conflicts: () => [], getSignalUsages: () => usages } as unknown as PlcRuntime;
  const viewer = { registry, signalStore: store };
  return { viewer, store, plc };
}

beforeEach(() => { snapshot.value = { state: 'disconnected', interfaces: [] }; });

describe('plan-2337 signal.reconcile — direction preflight', () => {
  it('finds SIM_MotionEnable before anything was written', () => {
    const { viewer, store, plc } = fixture();
    expect(store.getWriterInventory()).toEqual([]);
    const pre = collectDirectionPreflight(viewer as never, plc);
    expect(pre.static).toContainEqual(expect.objectContaining({
      signal: 'SIM_MotionEnable', kind: 'model-writes-plc-output', writer: 'plant-logic', at: 'Logic_Plant_Safety/Enable',
    }));
    expect(pre.observed).toEqual([]);
  });

  it('does not report a legitimate output of the virtual PLC, nor simulation-only plant logic', () => {
    const { viewer, plc } = fixture();
    const pre = collectDirectionPreflight(viewer as never, plc);
    expect(pre.static.map((f) => f.signal)).not.toContain('SIM_AutoRelease');
  });

  it('reports a registered schema FEEDBACK slot on a PLC output and the virtual PLC writing a PLC input', () => {
    const { viewer, plc } = fixture();
    const pre = collectDirectionPreflight(viewer as never, plc);
    expect(pre.static).toContainEqual(expect.objectContaining({
      signal: 'FG05_M_Conveyor', writer: 'component', kind: 'model-writes-plc-output', at: `FG05/Sensor ${PROBE}.Occupied`,
    }));
    expect(pre.static).toContainEqual(expect.objectContaining({ signal: 'BT_AutoStart', writer: 'virtual-plc', kind: 'virtual-plc-writes-plc-input', at: 'Station line 57' }));
  });

  it('does not report a schema CONTROL slot that reads a PLC output', () => {
    const { viewer, plc } = fixture();
    const pre = collectDirectionPreflight(viewer as never, plc);
    expect(pre.static.map((f) => f.signal)).not.toContain('FG05_Start');
  });

  it('keeps runtime observations apart: a local writer on an output, never the PLC writer', () => {
    const { viewer, store, plc } = fixture();
    createSignalWriter(store, 'component:Logic_Plant_Safety', 'component').set('SIM_MotionEnable', true);
    createSignalWriter(store, 'plc:Station', 'plugin', { slotContext: 'plc-program:Station' }).set('SIM_AutoRelease', true);
    const pre = collectDirectionPreflight(viewer as never, plc);
    expect(pre.observed).toEqual([expect.objectContaining({ signal: 'SIM_MotionEnable', writerKind: 'component', writeCount: 1 })]);
  });

  it('answers the preflight without a gateway, beside the "not connected" note', async () => {
    const { viewer } = fixture();
    const out = JSON.parse(await querySignalReconcile(viewer as never));
    expect(out.error).toMatch(/Not connected/);
    expect(out.direction.static.map((f: { signal: string }) => f.signal)).toContain('SIM_MotionEnable');
  });

  it('reports the type conflict against a CONNECT interface and marks the coupled finding', async () => {
    const { viewer } = fixture();
    const iface = {
      id: 'ctrlx', type: 'S7', enabled: true,
      signals: [
        { name: 'SIM_MotionEnable', type: 'PLCOutputBool', protocolAddress: 'DB1.DBX0.0', record: false },
        // The model writes this as a PLC OUTPUT, the interface calls it an input: a direction conflict.
        { name: 'SIM_AutoRelease', type: 'PLCInputBool', protocolAddress: 'DB1.DBX0.1', record: false },
      ],
    } as unknown as ConnectInterface;
    snapshot.value = { state: 'connected', interfaces: [iface] };
    const out = JSON.parse(await querySignalReconcile(viewer as never));
    expect(out.error).toBeUndefined();
    const report = out.interfaces[0];
    expect(report.categories['type-mismatch'].names.join(' ')).toContain('SIM_AutoRelease');
    // The plant-logic output is reported as such by the interface report, and the preflight marks it coupled.
    expect(report.categories['plant-internal'].names.join(' ')).toContain('SIM_MotionEnable');
    const finding = out.direction.static.find((f: { signal: string }) => f.signal === 'SIM_MotionEnable');
    expect(finding.coupledTo).toEqual(['ctrlx']);
  });

  it('keeps the old answer for an empty scene (no registry)', async () => {
    const out = JSON.parse(await querySignalReconcile({ modes: { activeMode: 'hmi' } } as never));
    expect(out).toEqual({ error: 'Not connected to a CONNECT gateway — connect in the CONNECT panel first.' });
  });
});
