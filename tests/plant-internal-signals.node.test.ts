// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { collectPlantInternalSignals, detectPlantInternalSignals } from '../src/core/engine/rv-plant-internal-signals';

describe('plant internal signals', () => {
  const outputs = ['SIM_MotionEnable', 'SIM_PartFeed_Run', 'SIM_ValveRemoval_Run', 'SIM_FG03_Enable'];
  const virtual = ['SIM_AutoRelease', 'SIM_FaultLatch', 'SIM_Parked_A'];
  const signalTypes = new Map([...outputs, ...virtual, 'NeverOutput'].map(n => [n, 'PLCOutputBool']));
  signalTypes.set('Feedback', 'PLCInputBool');
  it('uses active roots and PLC types, with readable writer identities', () => {
    const result = detectPlantInternalSignals({ signalTypes, roots: [
      { name: 'Safety', active: 'Always', writes: [...outputs, 'Feedback'].map(signalName => ({ signalName, step: 'Set' })) },
      { name: 'Virtual', active: 'Disconnected', writes: virtual.map(signalName => ({ signalName, step: 'Set' })) },
      { name: 'Disabled', active: 'Never', writes: [{ signalName: 'NeverOutput', step: 'Set' }] },
    ] });
    expect([...result.keys()]).toEqual(outputs);
    for (const name of outputs) expect(result.get(name)).toEqual({ writer: 'Safety/Set' });
  });
  it.each([undefined, 'DontChange', 'Connected'])('counts active %s as connected plant logic', active => {
    expect(detectPlantInternalSignals({ signalTypes, roots: [{ name: 'Root', active, writes: [{ signalName: outputs[0], step: 'Set' }] }] }).size).toBe(1);
  });
  it('detects float writers without relying on signal or root prefixes', () => {
    expect(detectPlantInternalSignals({ signalTypes: new Map([['Speed', 'PLCOutputFloat']]), roots: [{ name: 'Sequence', active: 'Always', writes: [{ signalName: 'Speed', step: 'SetSpeed' }] }] }).get('Speed')).toEqual({ writer: 'Sequence/SetSpeed' });
  });
  it('returns empty without plant logic', () => {
    expect(detectPlantInternalSignals({ signalTypes, roots: [] }).size).toBe(0);
  });
  it('collects resolved registry names rather than reference labels', () => {
    const root = new Object3D(); root.name = 'Safety';
    root.userData.realvirtual = { LogicStep_ParallelContainer: { Active: 'Always' } };
    const step = new Object3D(); step.name = 'Enable'; root.add(step);
    step.userData.realvirtual = { LogicStep_SetSignalBool: { Signal: { path: 'local', componentType: 'PLCOutputBool' } } };
    const signal = new Object3D(); signal.name = 'local';
    signal.userData.realvirtual = { PLCOutputBool: { Name: 'local' } };
    const registry = {
      getAll: <T,>(type: string) => type === 'PLCOutputBool' ? [{ path: 'signals/local', instance: { signalName: 'scoped.Enable' } as T }] : [],
      getNode: (_path: string) => signal,
      forEachNode: (callback: (path: string, node: Object3D) => void) => { callback('Safety', root); callback('Safety/Enable', step); },
      resolve: () => ({ signalAddress: 'signals/local' }),
    };
    expect([...collectPlantInternalSignals({ registry })]).toEqual([['scoped.Enable', { writer: 'Safety/Enable' }]]);
  });
});
