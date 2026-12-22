// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2406 default-mode guarantee: with Takeover = Model (the default) or without a ConnectionMode,
 * NOTHING changes against main (030e4f2ac). The per-signal registrations exist only in Signal scope, and the
 * outputs that count for a whole-model takeover are the snapshot of attach, not the refreshed placed-content set.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { ConnectionModeController, RVConnectionMode } from '../src/core/engine/rv-connection-mode';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVDriveCylinder } from '../src/core/engine/rv-drive-cylinder';
import { RVDriveTo, StepState } from '../src/core/engine/rv-logic-step';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerSignal } from '../src/core/engine/rv-signal-construction';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { claimLiveControl, registerInstanceLiveControl, resetSlotAuthority, setSignalLiveControlled } from '../src/core/engine/rv-slot-authority';
import { clearAllProblems } from '../src/core/hmi/problems-store';

const DT = 0.02;

function build(takeover: 'Model' | 'Signal' | 'none', withCylinder = false) {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Model'; scene.add(root);
  const node = new Object3D(); node.name = 'Axis'; root.add(node);
  const registry = new NodeRegistry();
  const store = new SignalStore();
  for (const [name, type, value] of [['Destination', 'PLCOutputFloat', 0], ['Out', 'PLCOutputBool', false], ['Placed', 'PLCOutputBool', false], ['Own', 'PLCOutputBool', false]] as const) {
    const signal = new Object3D(); signal.name = name; root.add(signal);
    registerSignal(signal, type, { Name: name, Status: { Value: value } }, NodeRegistry.computeNodePath(signal), store, registry);
  }
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  store.buildIndex();
  const path = NodeRegistry.computeNodePath(node);
  const drive = new RVDrive(node);
  drive.Direction = DriveDirection.LinearX; drive.TargetSpeed = 100; drive.initDrive();
  registry.register('Drive', path, drive);
  if (withCylinder) {
    const cylinder = new RVDriveCylinder(node);
    cylinder.Out = store.getPath('Out')!; cylinder.MinPos = 0; cylinder.MaxPos = 100; cylinder.TimeOut = 1;
    cylinder.init({ registry, signalStore: store, scene, root, transportManager: new RVTransportManager() });
    registry.register('Drive_Cylinder', path, cylinder);
  }
  const host = {
    connectionState: 'Disconnected' as 'Connected' | 'Disconnected',
    setConnectionState(state: 'Connected' | 'Disconnected') { this.connectionState = state; },
  };
  const controller = new ConnectionModeController(host);
  let component: RVConnectionMode | null = null;
  if (takeover !== 'none') {
    const modeNode = new Object3D(); modeNode.name = 'Mode'; root.add(modeNode);
    component = new RVConnectionMode(modeNode); component.Takeover = takeover; component.init();
  }
  const logicSteps: unknown[] = [];
  controller.attach(component, ['Own'], { registry, signalStore: store, logicSteps: () => logicSteps });
  return { store, drive, controller, logicSteps };
}

beforeEach(() => { resetSlotAuthority(); clearAllProblems(); });
afterEach(() => { resetSlotAuthority(); clearAllProblems(); vi.restoreAllMocks(); });

describe('default mode is unchanged (Takeover = Model / no ConnectionMode)', () => {
  it.each(['Model', 'none'] as const)('a DriveTo with a destination signal that has a live K3 binding owner still moves the drive (%s)', takeover => {
    const r = build(takeover);
    r.store.set('Destination', 50);
    setSignalLiveControlled('Destination', true); // the binding manager's own owner of the signal
    const step = new RVDriveTo(r.drive, 0, false, r.store.getPath('Destination'), r.store);
    r.logicSteps.push(step); r.controller.refreshSignalScope();
    step.start();
    expect(r.drive.liveControlled).toBe(false); // exactly as on main: no foreign registration gates the drive
    expect(step.state).toBe(StepState.Active);
    r.drive.update(DT); r.drive.update(DT);
    expect(r.drive.isRunning).toBe(true);
    expect(r.drive.currentPosition).toBeGreaterThan(0);
  });

  it.each(['Model', 'none'] as const)('no per-signal registration exists: a claim of a wired input does not gate or stop the drive (%s)', takeover => {
    const r = build(takeover, true);
    r.drive.startMove(100); r.drive.update(DT); r.drive.update(DT);
    expect(r.drive.isRunning).toBe(true);
    claimLiveControl('Out', 'interface:x');
    expect(r.drive.liveControlled).toBe(false);
    expect(r.drive.isRunning).toBe(true);
  });

  it('Signal scope registers when the model is LOADED with Takeover = Signal (attach), and releases on clear', () => {
    const r = build('Signal', true);
    r.drive.startMove(100); r.drive.update(DT); r.drive.update(DT);
    claimLiveControl('Out', 'interface:x');
    expect(r.drive.liveControlled).toBe(true);
    expect(r.drive.isRunning).toBe(false); // the first claim stopped it
    r.controller.clearSignalTakeover();
    expect(r.drive.liveControlled).toBe(false);
  });

  it('Model scope: the outputs that count for a whole-model takeover are the attach snapshot, not the refreshed placed-content set (PalletYard + live interface)', () => {
    const r = build('Model');
    r.controller.setModelOutputs(['Own', 'Placed']); // placed content arrives after the scene is ready
    r.controller.interfaceConnected('iface');
    // A write to an output of PLACED content: on main it is no model output, so nothing takes over.
    r.controller.interfaceWrites('iface', ['Placed']);
    expect(r.controller.state).toMatchObject({ mode: 'Simulation', takeover: false });
    expect(r.controller.modelOutputs.has('Placed')).toBe(false);
    r.controller.interfaceDisconnected('iface');
    expect(r.controller.state).toMatchObject({ mode: 'Simulation', takeover: false, connectionLost: false });
    // The model's own output still takes over, as on main.
    r.controller.interfaceConnected('iface');
    r.controller.interfaceWrites('iface', ['Own']);
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
  });

  it('Model scope: a signal rename does not change the whole-model takeover snapshot (main semantics)', () => {
    const r = build('Model');
    r.store.renameSignal('Own', 'Renamed');
    r.controller.interfaceConnected('iface');
    r.controller.interfaceWrites('iface', ['Renamed']); // main: the attach-time set still names Own, so this does not take over
    expect(r.controller.state).toMatchObject({ mode: 'Simulation', takeover: false });
  });

  it('Signal scope: the 3C output sets follow a rename', () => {
    const r = build('Signal');
    r.store.renameSignal('Own', 'Renamed');
    expect(r.controller.modelOutputs.has('Renamed')).toBe(true);
    expect(r.controller.modelOutputs.has('Own')).toBe(false);
  });

  it('a drive reset clears liveControlled unconditionally in default mode (K3-bound drive), and keeps a direct Signal-scope owner', () => {
    const r = build('Model', true);
    registerInstanceLiveControl(r.drive, 'Destination'); // the binding manager's registration of a mapped consumer
    setSignalLiveControlled('Destination', true);
    expect(r.drive.liveControlled).toBe(true);
    r.drive.reset(); // main: the flag is cleared; the binding manager re-derives it on its next tick
    expect(r.drive.liveControlled).toBe(false);
    const signalScope = build('Signal', true);
    signalScope.drive.startMove(100);
    claimLiveControl('Out', 'interface:x');
    expect(signalScope.drive.liveControlled).toBe(true);
    signalScope.drive.reset();
    expect(signalScope.drive.liveControlled).toBe(true); // a direct interface owner still holds the axis
  });

  it('Signal scope uses the refreshed set (Phase 3B needs placed outputs)', () => {
    const r = build('Signal');
    r.controller.setModelOutputs(['Own', 'Placed']);
    expect(r.controller.modelOutputs.has('Placed')).toBe(true);
  });
});
