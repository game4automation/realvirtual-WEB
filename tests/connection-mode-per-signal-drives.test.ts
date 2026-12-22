// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { CONTROLLED_STOP_PROBLEM, ConnectionModeController, RVConnectionMode, type ConnectionTakeover } from '../src/core/engine/rv-connection-mode';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { RVDriveSimple } from '../src/core/engine/rv-drive-simple';
import { RVDriveCylinder } from '../src/core/engine/rv-drive-cylinder';
import { RVDriveDestinationMotor } from '../src/core/engine/rv-drive-destination-motor';
import { RVDriveContinousDestination } from '../src/core/engine/rv-drive-continous-destination';
import { RVDriveUniDriveMotor } from '../src/core/engine/rv-drive-unidrive-motor';
import { disposePlacedRoot } from '../src/core/engine/rv-placement-integrate';
import { syncSignalLinksRuntime } from '../src/core/hmi/scene/rv-scene-executors';
import { RVErraticDriver } from '../src/core/engine/rv-erratic';
import { refreshSignalScope } from '../src/core/engine/rv-signal-scope-registrations';
import lateRefSource from '../src/core/engine/rv-late-component-ref.ts?raw';
import simulationSource from '../src/core/viewer/rv-viewer-simulation.ts?raw';
import logicEngineSource from '../src/core/engine/rv-logic-engine.ts?raw';
import { SimLoopFacadeImpl } from '../src/core/facades/sim-loop-facade';
import type { TickStage } from '../src/core/rv-tick-stages';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { RVDriveTo, StepState } from '../src/core/engine/rv-logic-step';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerSignal } from '../src/core/engine/rv-signal-construction';
import { SignalStore, createSignalWriter } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager, DEFAULT_HOLD_MS } from '../src/core/engine/rv-signal-binding-manager';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { claimLiveControl, isSignalLiveControlled, liveControlOwners, pendingLiveControlRederiveCount, releaseLiveControl, resetSlotAuthority, setSignalLiveControlled } from '../src/core/engine/rv-slot-authority';
import { resolveBindableSlots } from '../src/core/engine/rv-binding-slot-resolver';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { applyLiveEdit } from '../src/core/hmi/rv-value-resolver';
import { clearAllProblems, clearProblem, getProblem, getProblems, subscribeProblems } from '../src/core/hmi/problems-store';
import { BaseIndustrialInterface, type SignalDescriptor, type SignalValue } from '../src/interfaces/base-industrial-interface';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

const DT = 0.02;
const cleanups: Array<() => void> = [];

const BOOL_NAMES = new Set(['JogPlus', 'Forward', 'Forward2', 'Backward', 'Out', 'StartDrive', 'StartPositioning', 'Enable']);

class DriveInterface extends BaseIndustrialInterface {
  readonly id = 'drive-interface';
  readonly protocolName = 'Test';
  constructor(private names: string[]) { super(); }
  /** The gateway renames a signal; the next discovery carries the new name (plan-590). */
  remoteRename(from: string, to: string): void { this.names = this.names.map(name => (name === from ? to : name)); }
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected sendSignals(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> {
    return this.names.map(name => ({ name, type: BOOL_NAMES.has(name) ? 'bool' : 'float',
      direction: 'output', initialValue: BOOL_NAMES.has(name) ? false : 0 }));
  }
  push(values: Record<string, SignalValue>): void {
    for (const [name, value] of Object.entries(values)) this.pendingIncoming.set(name, value);
    this.onFixedUpdatePre(DT);
  }
}

function rig(scope: ConnectionTakeover = 'Signal', kind: boolean | 'cylinder' | 'motor' | 'continuous' | 'unidrive' | 'erratic' = true) {
  const follower = kind === true;
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Model'; scene.add(root);
  const node = new Object3D(); node.name = 'Axis'; root.add(node);
  node.userData.realvirtual = { Drive: {}, [follower ? 'Drive_FollowPosition' : 'Drive_Simple']: {} };
  const reapply = new SignalReapplyRegistry();
  const modeNode = new Object3D(); modeNode.name = 'Mode'; root.add(modeNode);
  modeNode.userData.realvirtual = { ConnectionMode: { StartMode: 'Simulation', Takeover: scope } };
  const registry = new NodeRegistry();
  const store = new SignalStore();
  for (const [name, type, value] of [
    ['Position', 'PLCOutputFloat', 0], ['Forward', 'PLCOutputBool', false],
    ['Feedback', 'PLCInputFloat', 0], ['Backward', 'PLCOutputBool', false], ['Out', 'PLCOutputBool', false],
    ['StartDrive', 'PLCOutputBool', false], ['Destination', 'PLCOutputFloat', 0],
    ['StartPositioning', 'PLCOutputBool', false], ['SetPosition', 'PLCOutputFloat', 0], ['JogPlus', 'PLCOutputBool', false], ['Enable', 'PLCOutputBool', false], ['Speed', 'PLCOutputFloat', 0], ['Accelaration', 'PLCOutputFloat', 0],
  ] as const) {
    const signal = new Object3D(); signal.name = name; root.add(signal);
    registerSignal(signal, type, { Name: name, Status: { Value: value } },
      NodeRegistry.computeNodePath(signal), store, registry);
  }
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  store.buildIndex();
  const path = NodeRegistry.computeNodePath(node);
  const drive = new RVDrive(node);
  drive.Direction = DriveDirection.LinearX; drive.TargetSpeed = 100;
  drive.initDrive(); registry.register('Drive', path, drive);
  const behavior = kind === 'cylinder' ? new RVDriveCylinder(node) : kind === 'motor' ? new RVDriveDestinationMotor(node)
    : kind === 'continuous' ? new RVDriveContinousDestination(node) : kind === 'unidrive' ? new RVDriveUniDriveMotor(node)
    : kind === 'erratic' ? new RVErraticDriver(node)
    : follower ? new RVDriveFollowPosition(node) : new RVDriveSimple(node);
  if (behavior instanceof RVDriveFollowPosition) {
    behavior.Position = store.getPath('Position')!;
    behavior.CurrentPosition = store.getPath('Feedback')!;
  } else if (behavior instanceof RVDriveCylinder) {
    behavior.Out = store.getPath('Out')!; behavior.MinPos = 0; behavior.MaxPos = 100; behavior.TimeOut = 1; behavior.TimeIn = 1;
  } else if (behavior instanceof RVDriveContinousDestination) {
    behavior.SignalDestination = store.getPath('Destination')!; behavior.TargetSpeed = 100; behavior.Acceleration = 1000;
  } else if (behavior instanceof RVErraticDriver) {
    behavior.SignalEnable = store.getPath('Enable')!; behavior.MinPos = 0; behavior.MaxPos = 100; behavior.Speed = 100;
  } else if (behavior instanceof RVDriveUniDriveMotor) {
    behavior.StartPositioning = store.getPath('StartPositioning')!; behavior.SetPosition = store.getPath('SetPosition')!;
  } else if (behavior instanceof RVDriveDestinationMotor) {
    behavior.Destination = store.getPath('Destination')!; behavior.StartDrive = store.getPath('StartDrive')!;
  } else {
    behavior.Forward = store.getPath('Forward')!; behavior.Backward = store.getPath('Backward')!;
  }
  behavior.init({ registry, signalStore: store, scene, root, transportManager: new RVTransportManager(), reapply });
  registry.register(kind === 'cylinder' ? 'Drive_Cylinder' : kind === 'motor' ? 'Drive_DestinationMotor'
    : kind === 'continuous' ? 'Drive_ContinousDestination' : kind === 'unidrive' ? 'Drive_UniDriveMotor'
    : kind === 'erratic' ? 'Drive_ErraticPosition'
    : follower ? 'Drive_FollowPosition' : 'Drive_Simple', path, behavior);
  const component = new RVConnectionMode(modeNode); component.Takeover = scope; component.init();
  registry.register('ConnectionMode', NodeRegistry.computeNodePath(modeNode), component);
  // The viewer runs one-shot callbacks after the next simulation step; the rig does it after the next drive update.
  const pendingSteps: Array<() => void> = [];
  const updateDrive = drive.update.bind(drive);
  drive.update = (dt: number) => { updateDrive(dt); for (const cb of pendingSteps.splice(0)) cb(); };
  const host = {
    connectionState: 'Connected' as 'Connected' | 'Disconnected',
    setConnectionState(state: 'Connected' | 'Disconnected') { this.connectionState = state; },
    syncLogicConnection: vi.fn(),
    afterNextStep: (cb: () => void) => {
      pendingSteps.push(cb);
      return () => { const index = pendingSteps.indexOf(cb); if (index >= 0) pendingSteps.splice(index, 1); };
    },
    reapplySignals: (names: ReadonlySet<string>) => reapply.reapplySignals(names, address => store.nameForPath(address)),
  };
  const controller = new ConnectionModeController(host);
  const logicSteps: unknown[] = [];
  controller.attach(component, ConnectionModeController.outputNames(registry), { registry, signalStore: store, logicSteps: () => logicSteps });
  const loadModel = vi.fn();
  const viewer = {
    scene, registry, signalStore: store, currentModelRoot: root, connectionMode: controller,
    transportManager: null, modes: { activeMode: 'editor' }, loadModel,
    getPlugin: () => undefined,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }), selectPaths() {}, clear() {} },
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {},
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
  } as unknown as RVViewer;
  cleanups.push(() => { controller.clearSignalTakeover(); (behavior as { dispose?: () => void }).dispose?.(); drive.dispose(); });
  const adapter = async (names = [follower ? 'Position' : 'Forward']) => {
    const iface = new DriveInterface(names);
    iface.onModelLoaded({} as never, viewer);
    cleanups.push(() => iface.dispose());
    await iface.connect({} as InterfaceSettings);
    return iface;
  };
  return { root, node, path, registry, store, drive, behavior, component, host, controller, viewer, adapter, loadModel, logicSteps };
}

/** Production command + document executors/history. No test-owned undo stack. */
function propertyEditor(r: ReturnType<typeof rig>, origin: 'ui' | 'mcp' = 'ui') {
  ensureComponentCommandsRegistered(); ensureEditorCommandsRegistered();
  const doc = scratchAssetDocument(r.viewer);
  setActiveAssetContext({ viewer: r.viewer, doc });
  cleanups.push(() => { setActiveAssetContext(null); doc.dispose(); });
  return {
    doc,
    async edit(scope: ConnectionTakeover) {
      const before = doc.getSnapshot().opCount;
      const result = await commandRegistry.execute('component.setFields', {
        path: NodeRegistry.computeNodePath(r.component.node), type: 'ConnectionMode',
        props: JSON.stringify({ Takeover: scope }),
      }, { viewer: r.viewer, origin });
      expect(result).toMatchObject({ ok: true, value: { applied: { Takeover: scope }, rejected: [] } });
      expect(doc.getSnapshot().opCount).toBe(before + 1);
      expect(r.component.node.userData.realvirtual.ConnectionMode.Takeover).toBe(scope);
      expect(r.component.Takeover).toBe(scope);
    },
  };
}

beforeEach(() => { vi.useFakeTimers(); resetSlotAuthority(); clearAllProblems(); });
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  resetSlotAuthority(); clearAllProblems(); vi.useRealTimers(); vi.restoreAllMocks();
});

describe('per-signal drive takeover (plan-2406 phase 3C / signals rule 5)', () => {
  it('moves a real Drive and follower directly, before the consumer in the same tick, without linking', async () => {
    const r = rig(); const iface = await r.adapter();
    expect(r.drive.liveControlled).toBe(true);
    expect(r.controller.state.mode).toBe('Simulation');
    for (const position of [25, 0, 62]) {
      iface.push({ Position: position }); r.drive.update(DT);
      expect(r.drive.currentPosition).toBe(position);
      expect(r.store.get('Feedback')).toBe(position);
      expect(r.node.position.x).toBeCloseTo(-position / 1000);
    }
  });

  it('continues following external positions after linking releases its overlapping owner', async () => {
    const r = rig();
    const manager = new SignalBindingManager(r.store, r.registry);
    manager.holdMs = 0; cleanups.push(() => manager.dispose());
    r.store.register('LinkedPosition', '__iface__/LinkedPosition', 12, 'PLCOutputFloat');
    r.store.registerSignalProvider({ interfaceId: 'linked', signal: 'LinkedPosition' }, true);
    const slot = resolveBindableSlots(r.node, r.store, r.registry).find(s => s.slot === 'Position');
    if (!slot || slot.kind === 'unavailable') throw new Error('Missing position slot');
    manager.bind('axis', r.node, { kind: slot.kind, componentPath: slot.componentPath,
      slot: 'Position', signal: 'LinkedPosition', interfaceId: 'linked', direction: 'plcOutput', enabled: true });
    manager.tick(DT); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(12);
    const iface = await r.adapter(); iface.push({ Position: 30 }); r.drive.update(DT);
    expect([...liveControlOwners('Position')].sort()).toEqual(['binding', 'interface:drive-interface']);
    r.store.setSignalProviderConnected({ interfaceId: 'linked' }, false);
    manager.tick(DT); r.drive.update(DT);
    expect([...liveControlOwners('Position')]).toEqual(['interface:drive-interface']);
    expect(r.store.get('Position')).toBe(30);
    for (const position of [45, 0, 71]) {
      iface.push({ Position: position }); manager.tick(DT); r.drive.update(DT);
      expect(r.drive.currentPosition).toBe(position);
    }
  });

  it('stops a running local DriveTo at announcement while external Forward stays FALSE', async () => {
    const r = rig('Signal', false);
    const step = new RVDriveTo(r.drive, 1000, false);
    step.start(); r.drive.update(DT);
    expect(r.drive.currentPosition).toBeGreaterThan(0);
    expect(r.drive.isRunning).toBe(true);
    const held = r.drive.currentPosition;
    const iface = await r.adapter(); // No value batch needed to stop the local move.
    expect(r.drive.isRunning).toBe(false);
    expect(r.store.get('Forward')).toBe(false);
    for (let i = 0; i < 5; i++) {
      iface.push({ Forward: false }); step.fixedUpdate(DT); r.drive.update(DT);
      expect(r.drive.currentPosition).toBe(held);
    }
    expect(step.state).toBe(StepState.Finished);
    // A later external command must survive completion of the suppressed step.
    iface.push({ Forward: true }); step.fixedUpdate(DT); r.drive.update(DT);
    // First tick: the drive integrates with the PREVIOUS tick's speed (rv-drive.ts, Unity parity), so it
    // arms the jog and the speed here and moves one tick later.
    expect(r.drive.jogForward).toBe(true);
    expect(r.drive.currentSpeed).toBeGreaterThan(0);
    iface.push({ Forward: true }); step.fixedUpdate(DT); r.drive.update(DT);
    expect(r.drive.currentPosition).toBeGreaterThan(held);
    expect(r.drive.jogForward).toBe(true);
  });

  it('keeps an external TRUE that arrives before the suppressed DriveTo completes', async () => {
    const r = rig('Signal', false);
    const step = new RVDriveTo(r.drive, 1000, false);
    step.start(); r.drive.update(DT);
    const held = r.drive.currentPosition;
    const iface = await r.adapter();
    expect(r.drive.isRunning).toBe(false);
    // TRUE arrives while the step still reports Running; completion must not clear the incoming command.
    expect(step.state).toBe(StepState.Active);
    iface.push({ Forward: true });
    step.fixedUpdate(DT); r.drive.update(DT);
    expect(step.state).toBe(StepState.Finished);
    expect(r.drive.jogForward).toBe(true);
    expect(r.drive.currentSpeed).toBeGreaterThan(0);
    iface.push({ Forward: true }); step.fixedUpdate(DT); r.drive.update(DT);
    expect(r.drive.currentPosition).toBeGreaterThan(held);
    expect(r.drive.jogForward).toBe(true);
  });

  it('hands back without a jump when a local writer synchronises, even at an unchanged level', async () => {
    const r = rig(); const iface = await r.adapter();
    iface.push({ Position: 42 }); r.drive.update(DT);
    iface.disconnect(); vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect(r.drive.liveControlled).toBe(false);
    // An external straggler, the relay and an unidentified writer cannot resume local following.
    createSignalWriter(r.store, 'interface:late', 'interface').set('Position', 99);
    createSignalWriter(r.store, 'component:signal-binding-manager', 'component').set('Position', 0);
    r.store.set('Position', 17); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(42);
    const local = createSignalWriter(r.store, 'plugin:local-motion', 'plugin');
    local.set('Position', 42); r.drive.update(DT); // planner synchronises to the actual pose
    expect(r.drive.currentPosition).toBe(42);
    local.set('Position', 43); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(43);
    // Reconnect and release again: the first local write can equal the last external level.
    await iface.connect({} as InterfaceSettings);
    iface.push({ Position: 64 }); r.drive.update(DT);
    iface.disconnect(); vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    local.set('Position', 64); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(64);
    local.set('Position', 65); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(65);
  });

  it('keeps the binding-only hand-back latch despite later local setpoints', () => {
    const r = rig();
    const manager = new SignalBindingManager(r.store, r.registry);
    manager.holdMs = 0; cleanups.push(() => manager.dispose());
    r.store.register('LinkedPosition', '__iface__/LinkedPosition', 27, 'PLCOutputFloat');
    r.store.registerSignalProvider({ interfaceId: 'linked', signal: 'LinkedPosition' }, true);
    const slot = resolveBindableSlots(r.node, r.store, r.registry).find(s => s.slot === 'Position');
    if (!slot || slot.kind === 'unavailable') throw new Error('Missing position slot');
    manager.bind('axis', r.node, { kind: slot.kind, componentPath: slot.componentPath,
      slot: 'Position', signal: 'LinkedPosition', interfaceId: 'linked', direction: 'plcOutput', enabled: true });
    manager.tick(DT); r.drive.update(DT);
    r.store.setSignalProviderConnected({ interfaceId: 'linked' }, false);
    manager.tick(DT); r.drive.update(DT);
    const local = createSignalWriter(r.store, 'plugin:local-motion', 'plugin');
    local.set('Position', 80); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(27);
    r.store.forceSignal('Position', 0); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(0);
  });
});

describe('Takeover property edits through commands and document history (phase 3C / commands rules 2, 3)', () => {
  it.each(['ui', 'mcp'] as const)('Model -> Signal with an active model takeover, undo and redo (%s)', async origin => {
    const r = rig('Model'); const iface = await r.adapter();
    iface.push({ Position: 10 });
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    const edit = propertyEditor(r, origin);
    const check = (scope: ConnectionTakeover) => {
      const signal = scope === 'Signal';
      expect(r.controller.takeoverScope).toBe(scope);
      expect(r.controller.state).toMatchObject({ mode: signal ? 'Simulation' : 'PLC', takeover: !signal, held: false });
      expect(isSignalLiveControlled('Position')).toBe(signal);
      expect(r.drive.liveControlled).toBe(signal);
      expect(r.loadModel).not.toHaveBeenCalled();
    };
    await edit.edit('Signal'); check('Signal');
    iface.push({ Position: 20 }); r.drive.update(DT); expect(r.drive.currentPosition).toBe(20);
    await edit.doc.undo(); check('Model');
    await edit.doc.redo(); check('Signal');
  });

  it('Signal -> Model releases direct ownership immediately; undo and redo without reload', async () => {
    const r = rig(); const iface = await r.adapter();
    iface.push({ Position: 22 }); r.drive.update(DT);
    const edit = propertyEditor(r);
    await edit.edit('Model');
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(isSignalLiveControlled('Position')).toBe(false);
    await edit.doc.undo();
    expect(r.controller.state).toMatchObject({ mode: 'Simulation', takeover: false });
    expect(isSignalLiveControlled('Position')).toBe(true);
    vi.advanceTimersByTime(DEFAULT_HOLD_MS * 2);
    expect(isSignalLiveControlled('Position')).toBe(true);
    iface.push({ Position: 28 }); r.drive.update(DT); expect(r.drive.currentPosition).toBe(28);
    await edit.doc.redo();
    expect(r.controller.takeoverScope).toBe('Model');
    expect(r.controller.state.takeover).toBe(true);
    expect(isSignalLiveControlled('Position')).toBe(false);
    expect(r.loadModel).not.toHaveBeenCalled();
  });

  it('cancels an active reconnect hold on Signal -> Model, including undo and redo', async () => {
    const r = rig(); const iface = await r.adapter();
    iface.push({ Position: 32 }); r.drive.update(DT);
    iface.disconnect(); vi.advanceTimersByTime(DEFAULT_HOLD_MS / 2);
    expect(isSignalLiveControlled('Position')).toBe(true);
    const edit = propertyEditor(r);
    await edit.edit('Model');
    expect(r.controller.takeoverScope).toBe('Model');
    expect(isSignalLiveControlled('Position')).toBe(false);
    expect(r.controller.state.takeover).toBe(false);
    await edit.doc.undo();
    expect(r.controller.takeoverScope).toBe('Signal');
    expect(isSignalLiveControlled('Position')).toBe(false); // disconnected supplier cannot reacquire
    await iface.connect({} as InterfaceSettings);
    expect(isSignalLiveControlled('Position')).toBe(true);
    vi.advanceTimersByTime(DEFAULT_HOLD_MS * 2); // old hold must not release the new claim
    expect(isSignalLiveControlled('Position')).toBe(true);
    await edit.doc.redo();
    expect(r.controller.takeoverScope).toBe('Model');
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(isSignalLiveControlled('Position')).toBe(false);
    expect(r.loadModel).not.toHaveBeenCalled();
  });

  it.each(['ui', 'mcp'] as const)('follower keeps following external Position values in Model scope after Signal -> Model, undo and redo (%s)', async origin => {
    const r = rig(); const iface = await r.adapter();
    iface.push({ Position: 22 }); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(22);
    const edit = propertyEditor(r, origin);
    const follow = (values: number[]) => {
      for (const position of values) {
        iface.push({ Position: position }); r.drive.update(DT);
        expect(r.drive.currentPosition).toBe(position);
        expect(r.store.get('Feedback')).toBe(position);
        expect(r.node.position.x).toBeCloseTo(-position / 1000);
      }
    };
    await edit.edit('Model');
    expect(r.controller.takeoverScope).toBe('Model');
    follow([35, 0, 48]);
    vi.advanceTimersByTime(DEFAULT_HOLD_MS * 2); // the old reconnect-hold deadline is long past
    follow([51, 0]);
    await edit.doc.undo();
    expect(r.controller.takeoverScope).toBe('Signal');
    follow([28, 0, 66]);
    await edit.doc.redo();
    expect(r.controller.takeoverScope).toBe('Model');
    follow([12, 0, 77]);
  });

  it.each(['ui', 'mcp'] as const)('keeps a settled external jog running across Model -> Signal, undo and redo (%s)', async origin => {
    const r = rig('Model', false); const iface = await r.adapter(['Forward']);
    iface.push({ Forward: true });
    for (let i = 0; i < 3; i++) r.drive.update(DT);
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(r.drive.jogForward).toBe(true);
    const edit = propertyEditor(r, origin);
    const keepsJogging = (scope: ConnectionTakeover) => {
      expect(r.controller.takeoverScope).toBe(scope);
      // The external TRUE is already stored and the store suppresses an unchanged level: the scoped replay of the
      // claimed signal brings the level command back after the controlled stop.
      expect(r.drive.jogForward).toBe(true);
      r.drive.update(DT);
      expect(r.drive.currentSpeed).toBeGreaterThan(0);
      let last = r.drive.currentPosition;
      for (let i = 0; i < 4; i++) {
        r.drive.update(DT);
        expect(r.drive.currentPosition).toBeGreaterThan(last);
        last = r.drive.currentPosition;
      }
      expect(r.drive.jogForward).toBe(true);
    };
    await edit.edit('Signal'); keepsJogging('Signal');
    await edit.doc.undo(); keepsJogging('Model');
    await edit.doc.redo(); keepsJogging('Signal');
  });

  it.each(['ui', 'mcp'] as const)('stops a local jog against a settled external FALSE across Model -> Signal, undo and redo (%s)', async origin => {
    const r = rig('Model', false); const iface = await r.adapter(['Forward']);
    iface.push({ Forward: false }); // settled FALSE; it still establishes the whole-model takeover
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    r.drive.jogForward = true; // a local jog, not from the interface
    for (let i = 0; i < 3; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBeGreaterThan(0);
    const edit = propertyEditor(r, origin);
    const staysStill = (scope: ConnectionTakeover) => {
      expect(r.controller.takeoverScope).toBe(scope);
      expect(r.drive.jogForward).toBe(false);
      r.drive.update(DT);
      const held = r.drive.currentPosition;
      for (let i = 0; i < 4; i++) { r.drive.update(DT); expect(r.drive.currentPosition).toBe(held); }
      expect(r.drive.currentSpeed).toBe(0);
    };
    await edit.edit('Signal'); staysStill('Signal');
    await edit.doc.undo(); staysStill('Model');
    await edit.doc.redo(); staysStill('Signal');
  });

  it.each(['ui', 'mcp'] as const)('stops a local DriveTo started before Model -> Signal (%s)', async origin => {
    const r = rig('Model', false); const iface = await r.adapter(['Forward']);
    iface.push({ Forward: false });
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    const step = new RVDriveTo(r.drive, 1000, false);
    step.start(); r.drive.update(DT); r.drive.update(DT);
    expect(r.drive.isRunning).toBe(true);
    const edit = propertyEditor(r, origin);
    await edit.edit('Signal');
    expect(r.drive.isRunning).toBe(false);
    r.drive.update(DT);
    const held = r.drive.currentPosition;
    for (let i = 0; i < 4; i++) { step.fixedUpdate(DT); r.drive.update(DT); expect(r.drive.currentPosition).toBe(held); }
    expect(r.drive.currentSpeed).toBe(0);
    await edit.doc.undo(); expect(r.controller.takeoverScope).toBe('Model');
    await edit.doc.redo(); expect(r.controller.takeoverScope).toBe('Signal');
    r.drive.update(DT); expect(r.drive.currentPosition).toBe(held);
  });

  it.each(['ui', 'mcp'] as const)('a cylinder travelling on a settled Out TRUE reaches its end across Model -> Signal, undo and redo (%s)', async origin => {
    const r = rig('Model', 'cylinder'); const iface = await r.adapter(['Out']);
    iface.push({ Out: true });
    for (let i = 0; i < 20; i++) r.drive.update(DT);
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(r.drive.currentPosition).toBeGreaterThan(0);
    expect(r.drive.currentPosition).toBeLessThan(90);
    const edit = propertyEditor(r, origin);
    await edit.edit('Signal');
    for (let i = 0; i < 120; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBeCloseTo(100, 0);
    await edit.doc.undo(); expect(r.controller.takeoverScope).toBe('Model');
    for (let i = 0; i < 5; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBeCloseTo(100, 0);
    await edit.doc.redo(); expect(r.controller.takeoverScope).toBe('Signal');
    for (let i = 0; i < 5; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBeCloseTo(100, 0);
  });

  // Round 6 (controlled stop, decided 2026-11-23): an edge-triggered consumer is stopped by the scope change and
  // needs a NEW start. This replaces the round-5 version of this test, which expected the move to be restored;
  // the decision changed, no pre-existing assertion was altered.
  it.each(['ui', 'mcp'] as const)('a destination motor is stopped by Model -> Signal, ignores an unchanged held StartDrive and moves on a NEW start (%s)', async origin => {
    const r = rig('Model', 'motor'); const iface = await r.adapter(['Destination', 'StartDrive']);
    iface.push({ Destination: 90 }); iface.push({ StartDrive: true });
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(r.drive.isRunning).toBe(true);
    const edit = propertyEditor(r, origin);
    await edit.edit('Signal');
    const held = r.drive.currentPosition;
    expect(r.drive.isRunning).toBe(false);
    iface.push({ StartDrive: true }); // unchanged held TRUE: no edge, no restart
    for (let i = 0; i < 20; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(held);
    iface.push({ StartDrive: false }); iface.push({ StartDrive: true }); // a NEW start
    for (let i = 0; i < 120; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBeCloseTo(90, 0);
    expect(r.drive.isRunning).toBe(false);
  });

  it.each(['ui', 'mcp'] as const)('keeps jogging on a renamed Forward signal across Model -> Signal and the inverse rename (%s)', async origin => {
    const r = rig('Model', false); const iface = await r.adapter(['Forward', 'Backward']);
    const rename = async (from: string, to: string) => {
      r.store.beginRename(from, to);
      iface.remoteRename(from, to);
      await iface.rediscover();
      r.store.renameSignal(from, to);
      r.store.endRename(from, to);
    };
    const edit = propertyEditor(r, origin);
    const keepsJogging = () => {
      expect(r.drive.jogForward).toBe(true);
      r.drive.update(DT); // the drive integrates with the previous tick's speed
      let last = r.drive.currentPosition;
      for (let i = 0; i < 4; i++) {
        r.drive.update(DT);
        expect(r.drive.currentPosition).toBeGreaterThan(last);
        last = r.drive.currentPosition;
      }
    };
    await rename('Forward', 'Forward2');
    iface.push({ Forward2: true, Backward: false });
    for (let i = 0; i < 3; i++) r.drive.update(DT);
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(r.drive.jogForward).toBe(true);
    await edit.edit('Signal'); keepsJogging();
    expect(isSignalLiveControlled('Forward2')).toBe(true);
    expect(isSignalLiveControlled('Forward')).toBe(false);
    await edit.doc.undo(); expect(r.controller.takeoverScope).toBe('Model');
    await rename('Forward2', 'Forward');
    expect(r.drive.jogForward).toBe(true);
    await edit.doc.redo(); expect(r.controller.takeoverScope).toBe('Signal');
    keepsJogging();
    expect(isSignalLiveControlled('Forward')).toBe(true);
  });

  const stopTraces = () => getProblems().filter(problem => problem.code === CONTROLLED_STOP_PROBLEM);

  it.each(['ui', 'mcp'] as const)('a positioning consumer (ContinousDestination) stops, ignores an unchanged destination and moves on the next one; each entry into Signal is traced (%s)', async origin => {
    const r = rig('Model', 'continuous'); const iface = await r.adapter(['Destination']);
    iface.push({ Destination: 60 });
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(r.drive.isRunning).toBe(true);
    expect(stopTraces()).toHaveLength(0);
    const edit = propertyEditor(r, origin);
    await edit.edit('Signal');
    expect(r.drive.isRunning).toBe(false);
    expect(stopTraces()).toHaveLength(0); // finalised after the next simulation step
    r.drive.update(DT);
    expect(stopTraces()).toHaveLength(1);
    expect(stopTraces()[0]).toMatchObject({ severity: 'info', componentType: 'ConnectionMode' });
    expect(stopTraces()[0].detail).toContain('Axis');
    const held = r.drive.currentPosition;
    iface.push({ Destination: 60 });
    for (let i = 0; i < 20; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(held); // nobody commanded it
    iface.push({ Destination: 30 });
    for (let i = 0; i < 160; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBeCloseTo(30, 0); // a NEW command moves it
    // Undo and redo: every change into Signal is a controlled stop and a NEW visible event, even though the
    // notice of the first stop is still present and the new one has identical content.
    const firstTrace = stopTraces()[0];
    await edit.doc.undo(); expect(r.controller.takeoverScope).toBe('Model');
    iface.push({ Destination: 90 });
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    expect(r.drive.isRunning).toBe(true);
    let notified = 0;
    const off = subscribeProblems(() => { notified++; });
    await edit.doc.redo(); expect(r.controller.takeoverScope).toBe('Signal');
    r.drive.update(DT); // the notice is finalised after the next simulation step
    off();
    expect(r.drive.isRunning).toBe(false);
    expect(notified).toBeGreaterThan(0);
    expect(stopTraces()).toHaveLength(1);
    expect(stopTraces()[0]).not.toBe(firstTrace);
    const held2 = r.drive.currentPosition;
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(held2);
  });

  it.each(['ui', 'mcp'] as const)('a UniDrive positioning command stops across Model -> Signal and needs a new StartPositioning edge (%s)', async origin => {
    const r = rig('Model', 'unidrive'); const iface = await r.adapter(['StartPositioning', 'SetPosition']);
    iface.push({ SetPosition: 50 }); iface.push({ StartPositioning: true });
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(r.drive.isRunning).toBe(true);
    const edit = propertyEditor(r, origin);
    await edit.edit('Signal');
    expect(r.drive.isRunning).toBe(false);
    expect(stopTraces()).toHaveLength(0); // finalised after the next simulation step
    r.drive.update(DT);
    expect(stopTraces()).toHaveLength(1);
    const held = r.drive.currentPosition;
    for (let i = 0; i < 20; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(held);
    iface.push({ StartPositioning: false }); r.drive.update(DT);
    iface.push({ StartPositioning: true });
    for (let i = 0; i < 120; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBeCloseTo(50, 0);
  });

  it('a local move is stopped when a cylinder signal is claimed at announcement and nothing restarts it; one trace, none when idle', async () => {
    const r = rig('Signal', 'cylinder');
    r.drive.startMove(100);
    for (let i = 0; i < 5; i++) r.drive.update(DT);
    const held = r.drive.currentPosition;
    expect(held).toBeGreaterThan(0);
    const iface = await r.adapter(['Out']);
    iface.push({ Out: false });
    expect(r.drive.isRunning).toBe(false);
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(held);
    expect(stopTraces()).toHaveLength(1);
    // An idle axis leaves no trace.
    clearProblem(CONTROLLED_STOP_PROBLEM);
    const idle = rig('Signal', 'cylinder'); await idle.adapter(['Out']);
    expect(getProblem(CONTROLLED_STOP_PROBLEM)).toBeUndefined();
  });

  it('a level command restored by the replay is not reported as stopped', async () => {
    const r = rig('Model', false); const iface = await r.adapter(['Forward']);
    iface.push({ Forward: true });
    for (let i = 0; i < 3; i++) r.drive.update(DT);
    await propertyEditor(r).edit('Signal');
    expect(r.drive.jogForward).toBe(true);
    expect(stopTraces()).toHaveLength(0);
  });

  it.each(['ui', 'mcp'] as const)('a mixed transition lists only the axis that stays stopped: a polled UniDrive jog resumes, a positioning axis does not (%s)', async origin => {
    const r = rig('Model', 'continuous');
    // A second axis with a polled level consumer, initialised through the production path (no manual registration).
    const node2 = new Object3D(); node2.name = 'Axis2'; r.root.add(node2);
    const path2 = NodeRegistry.computeNodePath(node2);
    r.registry.registerNode(path2, node2);
    const drive2 = new RVDrive(node2);
    drive2.Direction = DriveDirection.LinearX; drive2.TargetSpeed = 100; drive2.initDrive();
    r.registry.register('Drive', path2, drive2);
    const uni = new RVDriveUniDriveMotor(node2);
    uni.JogPlus = r.store.getPath('JogPlus')!;
    uni.init({ registry: r.registry, signalStore: r.store, scene: r.viewer.scene, root: r.root, transportManager: new RVTransportManager() });
    r.registry.register('Drive_UniDriveMotor', path2, uni);
    cleanups.push(() => { uni.dispose(); drive2.dispose(); });
    const iface = await r.adapter(['Destination', 'JogPlus']);
    iface.push({ Destination: 60, JogPlus: true });
    for (let i = 0; i < 10; i++) { uni.update(DT); drive2.update(DT); r.drive.update(DT); }
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(r.drive.isRunning).toBe(true);
    expect(drive2.jogForward).toBe(true);
    await propertyEditor(r, origin).edit('Signal');
    expect(r.drive.isRunning).toBe(false);
    expect(drive2.jogForward).toBe(false); // both were stopped by their first claim
    expect(stopTraces()).toHaveLength(0);
    uni.update(DT); drive2.update(DT); // the polled level resumes on its next update ...
    r.drive.update(DT); // ... and the notice is finalised after that step
    expect(drive2.jogForward).toBe(true);
    expect(stopTraces()).toHaveLength(1);
    expect(stopTraces()[0].detail).toMatch(/Stopped: Axis\./); // only the positioning axis, not Axis2
  });

  it.each(['ui', 'mcp'] as const)('a normally initialised wired destination motor without SignalLinks is stopped and traced on Model -> Signal; history: a new start moves it, redo stops it again with a new trace (%s)', async origin => {
    const r = rig('Model', 'motor'); const iface = await r.adapter(['Destination', 'StartDrive']);
    iface.push({ Destination: 90 }); iface.push({ StartDrive: true });
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    expect(r.drive.isRunning).toBe(true);
    const edit = propertyEditor(r, origin);
    await edit.edit('Signal');
    r.drive.update(DT);
    expect(r.drive.isRunning).toBe(false);
    expect(stopTraces()).toHaveLength(1);
    expect(stopTraces()[0].detail).toMatch(/Stopped: Axis\./);
    await edit.doc.undo(); expect(r.controller.takeoverScope).toBe('Model');
    iface.push({ StartDrive: false }); iface.push({ StartDrive: true }); // a new start
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    expect(r.drive.isRunning).toBe(true);
    let notified = 0;
    const off = subscribeProblems(() => { notified++; });
    await edit.doc.redo(); expect(r.controller.takeoverScope).toBe('Signal');
    r.drive.update(DT);
    off();
    expect(r.drive.isRunning).toBe(false);
    expect(notified).toBeGreaterThan(0);
    expect(stopTraces()).toHaveLength(1);
  });

  /** A second axis on its own node, initialised through the production path. */
  type AxisBehavior = { init(ctx: never): void; dispose(): void; update(dt: number): void };
  const addAxis = <B extends AxisBehavior>(r: ReturnType<typeof rig>, name: string, type: string, make: (node: Object3D) => B, parent: Object3D = r.root) => {
    const node = new Object3D(); node.name = name; parent.add(node);
    const path = NodeRegistry.computeNodePath(node);
    r.registry.registerNode(path, node);
    const drive = new RVDrive(node);
    drive.Direction = DriveDirection.LinearX; drive.TargetSpeed = 100; drive.initDrive();
    r.registry.register('Drive', path, drive);
    const behavior = make(node);
    r.registry.register(type, path, behavior);
    behavior.init({ registry: r.registry, signalStore: r.store, scene: r.viewer.scene, root: r.root, transportManager: new RVTransportManager() } as never);
    cleanups.push(() => { behavior.dispose(); drive.dispose(); });
    return { node, drive, behavior };
  };

  it.each(['ui', 'mcp'] as const)('an erratic positioner is registered through its SignalEnable (refSignalTypes) and stopped on Model -> Signal (%s)', async origin => {
    const r = rig('Model', 'erratic'); const iface = await r.adapter(['Enable']);
    (r.behavior as RVErraticDriver).random = () => 0.9; // a deterministic target far from the start
    iface.push({ Enable: true });
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(r.drive.isRunning).toBe(true);
    await propertyEditor(r, origin).edit('Signal');
    expect(r.drive.liveControlled).toBe(true);
    expect(r.drive.isRunning).toBe(false); // the first claim stopped it
  });

  it('a DriveTo that follows DestinationFromPLCOutput registers its drive for the takeover claims of that signal', () => {
    const r = rig('Signal', false);
    r.store.set('Destination', 50);
    const step = new RVDriveTo(r.drive, 0, false, r.store.getPath('Destination'), r.store);
    r.logicSteps.push(step); r.controller.refreshSignalScope(); // addSubtree refreshes the Signal-scope registrations
    step.start();
    r.drive.update(DT); r.drive.update(DT);
    expect(r.drive.isRunning).toBe(true);
    claimLiveControl('Destination', 'interface:x');
    expect(r.drive.liveControlled).toBe(true);
    expect(r.drive.isRunning).toBe(false);
  });

  it.each(['ui', 'mcp'] as const)('a late-resolved SignalDestination joins the live control: stopped and traced on Model -> Signal (%s)', async origin => {
    const r = rig('Model', false);
    const late = addAxis(r, 'Axis2', 'Drive_ContinousDestination', node => new RVDriveContinousDestination(node)); // SignalDestination unresolved at init
    late.behavior.SignalDestination = r.store.getPath('Destination')!; // the late reference resolves; entering Signal scope picks it up
    const iface = await r.adapter(['Destination']);
    iface.push({ Destination: 60 });
    for (let i = 0; i < 10; i++) { late.behavior.update(DT); late.drive.update(DT); r.drive.update(DT); }
    expect(r.controller.state).toMatchObject({ mode: 'PLC', takeover: true });
    expect(late.drive.isRunning).toBe(true);
    await propertyEditor(r, origin).edit('Signal');
    expect(late.drive.isRunning).toBe(false);
    r.drive.update(DT);
    expect(stopTraces()).toHaveLength(1);
    expect(stopTraces()[0].detail).toMatch(/Stopped: Axis2\./);
    expect(lateRefSource).toMatch(/refreshSignalScope\(\)/); // the production late-reference path refreshes a running Signal scope
  });

  it('in Signal scope: a late-assigned reference and an unresolved address that becomes a registered signal join the live control; a replaced reference moves the association', () => {
    const r = rig('Signal', false);
    const late = addAxis(r, 'Axis2', 'Drive_ContinousDestination', node => new RVDriveContinousDestination(node));
    const consumer = late.behavior as unknown as { liveControlled?: boolean };
    late.behavior.SignalDestination = 'p/Late'; // not a registered path yet
    refreshSignalScope(); // the late-reference / edit route
    r.store.register('LateName', 'p/Late', 0, 'PLCOutputFloat'); r.store.buildIndex();
    r.store.notifyCatalogChanged({ registered: ['LateName'], released: [], removed: [], metaChanged: [] }); // the editor-sync catalog wave
    claimLiveControl('LateName', 'interface:x');
    expect(late.drive.liveControlled).toBe(true);
    expect(consumer.liveControlled).toBe(true); // the consumer (Profidrive / Erratic hooks) is associated as well as the drive
    // An edit that replaces the reference removes the association with the old signal ...
    late.behavior.SignalDestination = r.store.getPath('Destination')!;
    refreshSignalScope();
    expect(late.drive.liveControlled).toBe(false);
    expect(consumer.liveControlled).toBe(false);
    // ... and acquires the new one.
    claimLiveControl('Destination', 'interface:y');
    expect(late.drive.liveControlled).toBe(true);
    expect(consumer.liveControlled).toBe(true);
    r.controller.clearSignalTakeover();
    expect(late.drive.liveControlled).toBe(false); // clear releases every registration
    expect(consumer.liveControlled).toBe(false);
  });

  it.each(['ui', 'mcp'] as const)('a follower that moved in the step is not listed; a positioning axis that stays stopped is (%s)', async origin => {
    const r = rig('Model', true);
    const axis2 = addAxis(r, 'Axis2', 'Drive_ContinousDestination', node => { const b = new RVDriveContinousDestination(node); b.SignalDestination = r.store.getPath('Destination')!; b.Acceleration = 1000; return b; });
    const iface = await r.adapter(['Position', 'Destination']);
    iface.push({ Position: 10, Destination: 60 });
    for (let i = 0; i < 10; i++) { axis2.behavior.update(DT); axis2.drive.update(DT); r.drive.update(DT); }
    iface.push({ Position: 20 }); r.drive.update(DT);
    expect(axis2.drive.isRunning).toBe(true);
    await propertyEditor(r, origin).edit('Signal');
    iface.push({ Position: 30 }); // the follower keeps following the incoming positions
    axis2.behavior.update(DT); axis2.drive.update(DT);
    r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(30);
    expect(stopTraces()).toHaveLength(1);
    expect(stopTraces()[0].detail).toMatch(/Stopped: Axis2\./);
  });

  it('a pending controlled-stop notice is cancelled by a scope change and by clear; nothing stale is published (real sim-loop facade)', async () => {
    const facade = new SimLoopFacadeImpl({} as RVViewer);
    const tickCount = () => facade._snapshotTicks(2 as TickStage).length;
    const step = () => { for (const entry of [...facade._snapshotTicks(2 as TickStage)]) entry.callback(DT); };
    const r = rig('Model', 'continuous'); const iface = await r.adapter(['Destination']);
    r.host.afterNextStep = (cb: () => void) => { const off = facade.onTick(2 as TickStage, () => { off(); cb(); }); return off; };
    iface.push({ Destination: 60 });
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    const edit = propertyEditor(r);
    // Paused: the transition leaves its notice pending on the real facade ...
    await edit.edit('Signal');
    expect(tickCount()).toBe(1);
    // ... a scope change cancels it (the subscription itself is retired), so stepping publishes nothing stale.
    await edit.doc.undo();
    expect(tickCount()).toBe(0);
    step();
    expect(stopTraces()).toHaveLength(0);
    // clear cancels as well.
    iface.push({ Destination: 90 });
    for (let i = 0; i < 10; i++) r.drive.update(DT);
    await edit.doc.redo();
    expect(tickCount()).toBe(1);
    r.controller.clearSignalTakeover();
    expect(tickCount()).toBe(0);
    step();
    expect(stopTraces()).toHaveLength(0);
    // The simulation reset is wired to the same cancellation.
    expect(simulationSource).toMatch(/'simulation-reset', \(\) => connectionMode\.cancelPendingStopNotice\(\)/);
  });

  it('hands back through an identified plugin writer batch (setMany): sync at the same value, then a new value', async () => {
    const r = rig(); const iface = await r.adapter();
    iface.push({ Position: 42 }); r.drive.update(DT);
    iface.disconnect(); vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect(r.drive.liveControlled).toBe(false);
    const local = createSignalWriter(r.store, 'plugin:local-motion', 'plugin');
    local.setMany({ Position: 42 }); r.drive.update(DT); // synchronises to the actual pose, unchanged level
    expect(r.drive.currentPosition).toBe(42);
    local.setMany({ Position: 43 }); r.drive.update(DT); // a new value is followed
    expect(r.drive.currentPosition).toBe(43);
    // No extra value-change events: a batch member only notifies the applied-write observer.
    const seen: unknown[] = [];
    r.store.subscribe('Position', v => seen.push(v));
    local.setMany({ Position: 43 });
    expect(seen).toEqual([]);
  });

  it.each(['ui', 'mcp'] as const)('entering Signal at runtime: a consumer of a signal that only had a binding owner gets the controlled stop when the direct owner arrives (%s)', async origin => {
    const r = rig('Model', false);
    r.store.set('Destination', 50);
    setSignalLiveControlled('Destination', true); // a binding owner of another component holds the signal
    const step = new RVDriveTo(r.drive, 0, false, r.store.getPath('Destination'), r.store);
    r.logicSteps.push(step);
    step.start(); // the axis is not registered anywhere: it moves
    r.drive.update(DT); r.drive.update(DT);
    expect(r.drive.isRunning).toBe(true);
    const iface = await r.adapter(['Destination']);
    iface.push({ Destination: 50 });
    await propertyEditor(r, origin).edit('Signal');
    expect(r.drive.liveControlled).toBe(true);
    expect(r.drive.isRunning).toBe(false); // the first direct owner stopped it although the binding had raised its flag
    r.drive.update(DT);
    expect(stopTraces()).toHaveLength(1);
  });

  it('in Signal scope a DriveTo (or consumer) newly associated with an ALREADY directly owned signal is stopped once, and an unchanged rescan does nothing', async () => {
    const r = rig('Signal', false);
    const iface = await r.adapter(['Destination']);
    iface.push({ Destination: 50 });
    expect(isSignalLiveControlled('Destination')).toBe(true);
    const step = new RVDriveTo(r.drive, 0, false, r.store.getPath('Destination'), r.store);
    step.start(); // a new logic subtree started its move before the refresh ...
    r.drive.update(DT); r.drive.update(DT);
    expect(r.drive.isRunning).toBe(true);
    r.logicSteps.push(step); r.controller.refreshSignalScope(); // ... register: the controlled-stop edge is delivered once
    expect(r.drive.isRunning).toBe(false);
    r.drive.update(DT);
    expect(stopTraces()).toHaveLength(1);
    r.drive.startMove(80); r.drive.update(DT);
    r.controller.refreshSignalScope(); // unchanged rescan: no new stop
    expect(r.drive.isRunning).toBe(true);
    // The engine registers a new subtree BEFORE its roots can start.
    expect(logicEngineSource).toMatch(/populateStepByPath\(step, tl\.node\);\s*refreshSignalScope\(\);[^]*?registerRoot\(/);
  });

  it('in Signal scope a late reference onto an already owned input stops the moving axis once', async () => {
    const r = rig('Signal', false);
    const late = addAxis(r, 'Axis2', 'Drive_ContinousDestination', node => new RVDriveContinousDestination(node));
    const iface = await r.adapter(['Destination']);
    iface.push({ Destination: 50 });
    late.drive.startMove(80); late.drive.update(DT); late.drive.update(DT);
    expect(late.drive.isRunning).toBe(true);
    late.behavior.SignalDestination = r.store.getPath('Destination')!; // the reference resolves late
    refreshSignalScope();
    expect(late.drive.isRunning).toBe(false);
  });

  it('component removal and undo refresh the Signal-scope registrations (editor-structure-changed / placement removal)', async () => {
    const r = rig('Signal', false);
    const axis = addAxis(r, 'Axis2', 'Drive_ContinousDestination', node => { const b = new RVDriveContinousDestination(node); b.SignalDestination = r.store.getPath('Destination')!; return b; });
    const path = NodeRegistry.computeNodePath(axis.node);
    r.controller.refreshSignalScope();
    // The behaviour is removed (the drive stays): no association is left, a claim neither gates nor stops the axis.
    r.registry.unregisterComponent('Drive_ContinousDestination', path);
    r.controller.refreshSignalScope();
    axis.drive.startMove(80); axis.drive.update(DT);
    claimLiveControl('Destination', 'interface:x');
    expect(axis.drive.liveControlled).toBe(false);
    expect(axis.drive.isRunning).toBe(true);
    releaseLiveControl('Destination', 'interface:x');
    // Undo re-creates the behaviour: it is associated again by the refresh.
    r.registry.register('Drive_ContinousDestination', path, axis.behavior);
    r.controller.refreshSignalScope();
    claimLiveControl('Destination', 'interface:y');
    expect(axis.drive.liveControlled).toBe(true);
    expect(axis.drive.isRunning).toBe(false);
    // The production events are wired to the same refresh.
    expect(simulationSource).toMatch(/'editor-structure-changed', \(\) => connectionMode\.refreshSignalScope\(\)/);
  });

  it('default mode: after a drive reset a steady live K3 mapping re-derives the flag at the next binding tick (real SignalBindingManager)', () => {
    // A drive whose every input slot is mapped: no direct-property slot refreshes the flag every tick.
    const r = rig('Model', false);
    const simple = r.behavior as RVDriveSimple;
    simple.Enable = r.store.getPath('Enable')!; simple.Speed = r.store.getPath('Speed')!; simple.Accelaration = r.store.getPath('Accelaration')!;
    const manager = new SignalBindingManager(r.store, r.registry);
    cleanups.push(() => manager.dispose());
    r.store.register('LinkedForward', '__iface__/LinkedForward', false, 'PLCOutputBool');
    r.store.registerSignalProvider({ interfaceId: 'linked', signal: 'LinkedForward' }, true);
    const slots = resolveBindableSlots(r.node, r.store, r.registry);
    expect(slots.filter(x => x.kind === 'direct-property')).toHaveLength(0);
    const slot = slots.find(x => x.slot === 'Forward');
    if (!slot || slot.kind === 'unavailable') throw new Error('Missing forward slot');
    manager.bind('axis', r.node, { kind: slot.kind, componentPath: slot.componentPath,
      slot: 'Forward', signal: 'LinkedForward', interfaceId: 'linked', direction: 'plcOutput', enabled: true });
    manager.tick(DT);
    expect(r.drive.liveControlled).toBe(true); // the live mapping gates its drive
    r.drive.reset();
    expect(r.drive.liveControlled).toBe(false); // exactly as on main right after the reset ...
    manager.tick(DT);
    expect(r.drive.liveControlled).toBe(true); // ... and true again at the next binding tick, as the old per-tick write did
    const step = new RVDriveTo(r.drive, 40, false);
    step.start();
    expect(step.reason).toBe('suppressed-live'); // a local DriveTo stays suppressed
    manager.tick(DT);
    expect(r.drive.liveControlled).toBe(true);
  });

  it('removing a placement through the production route (disposePlacedRoot) releases its Signal-scope associations', async () => {
    const r = rig('Signal', false);
    const axis = addAxis(r, 'Placed', 'Drive_ContinousDestination', node => { const b = new RVDriveContinousDestination(node); b.SignalDestination = r.store.getPath('Destination')!; return b; });
    r.controller.refreshSignalScope();
    axis.drive.startMove(80); axis.drive.update(DT); axis.drive.update(DT);
    expect(axis.drive.isRunning).toBe(true);
    const host = { registry: r.registry, signalStore: r.store, drives: [axis.drive], emit: () => {}, markRenderDirty: () => {} };
    disposePlacedRoot(host as never, axis.node);
    expect(r.registry.getByPath('Drive', NodeRegistry.computeNodePath(axis.node))).toBeNull();
    claimLiveControl('Destination', 'interface:x'); // the old external signal: no removed drive is reached
    expect(axis.drive.liveControlled).toBe(false);
    expect(axis.drive.isRunning).toBe(true); // not stopped, i.e. not associated any more
    r.drive.update(DT);
    expect(stopTraces()).toHaveLength(0); // and no removed drive appears in a notice
  });

  it.each(['set', 'setMany'] as const)('a follower keeps its hand-back after its Position signal is renamed (%s)', async mode => {
    const r = rig(); const iface = await r.adapter();
    iface.push({ Position: 42 }); r.drive.update(DT);
    r.store.beginRename('Position', 'Position2');
    iface.remoteRename('Position', 'Position2');
    await iface.rediscover();
    r.store.renameSignal('Position', 'Position2');
    r.store.endRename('Position', 'Position2');
    iface.push({ Position2: 50 }); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(50);
    iface.disconnect(); vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect(r.drive.liveControlled).toBe(false);
    const local = createSignalWriter(r.store, 'plugin:local-motion', 'plugin');
    const write = (value: number) => (mode === 'set' ? local.set('Position2', value) : local.setMany({ Position2: value }));
    write(50); r.drive.update(DT); // the planner synchronises to the actual pose (same value)
    expect(r.drive.currentPosition).toBe(50);
    write(51); r.drive.update(DT); // a new value is followed
    expect(r.drive.currentPosition).toBe(51);
  });

  it('default mode: a K3 binding release after a drive reset creates no hold in the follower (main tick-based behaviour)', () => {
    const r = rig('Model');
    const manager = new SignalBindingManager(r.store, r.registry);
    manager.holdMs = 100; cleanups.push(() => manager.dispose()); // five binding ticks of reconnect hold
    r.store.register('LinkedPosition', '__iface__/LinkedPosition', 42, 'PLCOutputFloat');
    r.store.registerSignalProvider({ interfaceId: 'linked', signal: 'LinkedPosition' }, true);
    const slot = resolveBindableSlots(r.node, r.store, r.registry).find(s => s.slot === 'Position');
    if (!slot || slot.kind === 'unavailable') throw new Error('Missing position slot');
    manager.bind('axis', r.node, { kind: slot.kind, componentPath: slot.componentPath,
      slot: 'Position', signal: 'LinkedPosition', interfaceId: 'linked', direction: 'plcOutput', enabled: true });
    manager.tick(DT); r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(42);
    r.store.setSignalProviderConnected({ interfaceId: 'linked' }, false);
    for (let i = 0; i < 4; i++) { manager.tick(DT); r.drive.update(DT); } // inside the reconnect hold
    r.drive.reset(); // main: reset clears the follower's tick-based latch
    expect(r.drive.currentPosition).toBe(0);
    for (let i = 0; i < 3; i++) { manager.tick(DT); r.drive.update(DT); } // the hold expires, Position is neutralised to 0
    expect(r.store.get('Position')).toBe(0);
    expect(r.drive.currentPosition).toBe(0);
    // Main follows a later identified local write; a binding release must not have created a hold.
    createSignalWriter(r.store, 'plugin:local-motion', 'plugin').set('Position', 5);
    r.drive.update(DT);
    expect(r.drive.currentPosition).toBe(5);
  });

  it('reset marks: an unbound drive is not marked; a mapped drive disposed before the next tick leaves no mark; normal recovery returns the count to 0', () => {
    const r = rig('Model');
    expect(pendingLiveControlRederiveCount()).toBe(0);
    r.drive.reset();
    expect(pendingLiveControlRederiveCount()).toBe(0); // nothing is registered for this drive: nothing to re-derive
    const manager = new SignalBindingManager(r.store, r.registry);
    cleanups.push(() => manager.dispose());
    r.store.register('LinkedPosition', '__iface__/LinkedPosition', 12, 'PLCOutputFloat');
    r.store.registerSignalProvider({ interfaceId: 'linked', signal: 'LinkedPosition' }, true);
    const slot = resolveBindableSlots(r.node, r.store, r.registry).find(s => s.slot === 'Position');
    if (!slot || slot.kind === 'unavailable') throw new Error('Missing position slot');
    manager.bind('axis', r.node, { kind: slot.kind, componentPath: slot.componentPath,
      slot: 'Position', signal: 'LinkedPosition', interfaceId: 'linked', direction: 'plcOutput', enabled: true });
    manager.tick(DT);
    r.drive.reset();
    expect(pendingLiveControlRederiveCount()).toBe(1);
    r.drive.dispose(); // disposed before the next tick
    expect(pendingLiveControlRederiveCount()).toBe(0);
    r.drive.reset(); r.drive.dispose();
    manager.tick(DT);
    expect(pendingLiveControlRederiveCount()).toBe(0);
    // Normal recovery.
    const second = rig('Model');
    const manager2 = new SignalBindingManager(second.store, second.registry);
    cleanups.push(() => manager2.dispose());
    second.store.register('LinkedPosition', '__iface__/LinkedPosition', 12, 'PLCOutputFloat');
    second.store.registerSignalProvider({ interfaceId: 'linked', signal: 'LinkedPosition' }, true);
    const slot2 = resolveBindableSlots(second.node, second.store, second.registry).find(s => s.slot === 'Position');
    if (!slot2 || slot2.kind === 'unavailable') throw new Error('Missing position slot');
    manager2.bind('axis', second.node, { kind: slot2.kind, componentPath: slot2.componentPath,
      slot: 'Position', signal: 'LinkedPosition', interfaceId: 'linked', direction: 'plcOutput', enabled: true });
    manager2.tick(DT);
    second.drive.reset();
    expect(pendingLiveControlRederiveCount()).toBe(1);
    manager2.tick(DT);
    expect(second.drive.liveControlled).toBe(true);
    expect(pendingLiveControlRederiveCount()).toBe(0);
  });

  it('removing a placement through the production route releases the K3 registrations of its elements too', async () => {
    const r = rig('Signal', false);
    const axis = addAxis(r, 'Placed', 'Drive_ContinousDestination', node => { const b = new RVDriveContinousDestination(node); b.SignalDestination = r.store.getPath('Destination')!; return b; });
    axis.node.userData.realvirtual = { Drive: {}, Drive_ContinousDestination: {} };
    const manager = new SignalBindingManager(r.store, r.registry);
    cleanups.push(() => manager.dispose());
    r.store.register('LinkedDestination', '__iface__/LinkedDestination', 5, 'PLCOutputFloat');
    r.store.registerSignalProvider({ interfaceId: 'linked', signal: 'LinkedDestination' }, true);
    const slot = resolveBindableSlots(axis.node, r.store, r.registry).find(s => s.slot === 'SignalDestination');
    if (!slot || slot.kind === 'unavailable') throw new Error('Missing destination slot: ' + resolveBindableSlots(axis.node, r.store, r.registry).map(x => x.slot + ':' + x.kind).join(','));
    manager.bind('placed-1', axis.node, { kind: slot.kind, componentPath: slot.componentPath,
      slot: 'SignalDestination', signal: 'LinkedDestination', interfaceId: 'linked', direction: 'plcOutput', enabled: true });
    manager.tick(DT);
    r.controller.refreshSignalScope();
    axis.drive.startMove(80); axis.drive.update(DT); axis.drive.update(DT);
    const host = { registry: r.registry, signalStore: r.store, drives: [axis.drive], emit: () => {}, markRenderDirty: () => {}, signalBindingManager: manager };
    disposePlacedRoot(host as never, axis.node, { bindingId: 'placed-1' });
    claimLiveControl('Destination', 'interface:x'); // the model signal outside the placement
    expect(axis.drive.liveControlled).toBe(false);
    expect(axis.drive.isRunning).toBe(true);
    r.drive.update(DT);
    expect(stopTraces()).toHaveLength(0);
  });

  it.each(['with', 'without'] as const)('placement removal releases EVERY retained K3 registration of its subtree (field executor, mappings cleared, removePlacement route), without growing retention (Model scope, %s ConnectionMode)', variant => {
    const r = rig('Model', false);
    if (variant === 'without') r.controller.attach(null, [], null); // a model without a ConnectionMode component
    const manager = new SignalBindingManager(r.store, r.registry);
    cleanups.push(() => manager.dispose());
    r.store.register('LinkedDestination', '__iface__/LinkedDestination', 5, 'PLCOutputFloat');
    r.store.registerSignalProvider({ interfaceId: 'linked', signal: 'LinkedDestination' }, true);
    const viewerFake = { registry: r.registry, signalBindingManager: manager } as never;
    const retained = () => (manager as unknown as { _liveControlRegistrations: Map<string, unknown> })._liveControlRegistrations.size;
    for (let i = 0; i < 3; i++) {
      const root = new Object3D(); root.name = `Placement${i}`; r.root.add(root);
      r.registry.registerNode(NodeRegistry.computeNodePath(root), root);
      const axis = addAxis(r, 'Axis', 'Drive_ContinousDestination', node => { const b = new RVDriveContinousDestination(node); b.SignalDestination = r.store.getPath('Destination')!; return b; }, root);
      axis.node.userData.realvirtual = { Drive: {}, Drive_ContinousDestination: {} };
      const path = NodeRegistry.computeNodePath(axis.node);
      const slot = resolveBindableSlots(axis.node, r.store, r.registry).find(x => x.slot === 'SignalDestination');
      if (!slot || slot.kind === 'unavailable') throw new Error('Missing destination slot');
      // The normal field executor route: set a mapping on the node, then clear it (keyed by the node path).
      const mapping = { kind: slot.kind, componentPath: slot.componentPath, slot: 'SignalDestination', signal: 'LinkedDestination',
        interfaceId: 'linked', direction: 'plcOutput', enabled: true };
      syncSignalLinksRuntime(viewerFake, path, 'SignalLinks', 'Mappings', [mapping]);
      manager.tick(DT);
      syncSignalLinksRuntime(viewerFake, path, 'SignalLinks', 'Mappings', []);
      expect(retained()).toBeGreaterThan(0); // an ordinary unbind of a present consumer keeps its registration
      // The production removal route (viewer.structural.removePlacement): no bindingId.
      disposePlacedRoot({ registry: r.registry, signalStore: r.store, drives: [axis.drive], emit: () => {}, markRenderDirty: () => {}, signalBindingManager: manager } as never, root);
      claimLiveControl('Destination', `interface:x${i}`);
      expect(axis.drive.liveControlled).toBe(false); // the removed drive is not reached
      releaseLiveControl('Destination', `interface:x${i}`);
      expect(retained()).toBe(0); // no retention left behind
    }
  });

  it.each(['with', 'without'] as const)('aggregate scope: removing ONLY a nested placement releases its retained registrations but keeps a sibling consumer under the same ancestor key (%s ConnectionMode)', variant => {
    const r = rig('Model', false);
    if (variant === 'without') r.controller.attach(null, [], null); // a model without a ConnectionMode component
    const manager = new SignalBindingManager(r.store, r.registry);
    cleanups.push(() => manager.dispose());
    r.store.register('LinkedDestination', '__iface__/LinkedDestination', 5, 'PLCOutputFloat');
    r.store.registerSignalProvider({ interfaceId: 'linked', signal: 'LinkedDestination' }, true);
    const viewerFake = { registry: r.registry, signalBindingManager: manager } as never;
    const make = (signalName: string) => (node: Object3D) => { const b = new RVDriveContinousDestination(node); b.SignalDestination = r.store.getPath(signalName)!; return b; };
    const outer = new Object3D(); outer.name = 'Outer'; r.root.add(outer);
    r.registry.registerNode(NodeRegistry.computeNodePath(outer), outer);
    const outerPath = NodeRegistry.computeNodePath(outer);
    const sibling = addAxis(r, 'Sibling', 'Drive_ContinousDestination', make('Speed'), outer); // consumes E = Speed
    sibling.node.userData.realvirtual = { Drive: {}, Drive_ContinousDestination: {} };
    const hooks = vi.fn();
    const removedDrives: RVDrive[] = [];
    const registrationsOf = () => (manager as unknown as { _liveControlRegistrations: Map<string, Array<{ node: Object3D }>> })._liveControlRegistrations;
    for (let i = 0; i < 3; i++) {
      const nested = new Object3D(); nested.name = `Nested${i}`; outer.add(nested);
      r.registry.registerNode(NodeRegistry.computeNodePath(nested), nested);
      const axis = addAxis(r, 'Axis', 'Drive_ContinousDestination', make('Destination'), nested); // consumes D outside the nested placement
      axis.node.userData.realvirtual = { Drive: {}, Drive_ContinousDestination: {} };
      axis.drive.onLiveControlChanged = hooks;
      removedDrives.push(axis.drive);
      const slot = resolveBindableSlots(outer, r.store, r.registry).find(x => x.slot === 'SignalDestination' && x.kind === 'mapped-signal' && x.targetName === 'Destination');
      if (!slot || slot.kind === 'unavailable') throw new Error('Missing nested destination slot');
      const mapping = { kind: slot.kind, componentPath: slot.componentPath, slot: 'SignalDestination', signal: 'LinkedDestination',
        interfaceId: 'linked', direction: 'plcOutput', enabled: true };
      syncSignalLinksRuntime(viewerFake, outerPath, 'SignalLinks', 'Mappings', [mapping]); // an aggregate mapping on the OUTER element
      manager.tick(DT);
      syncSignalLinksRuntime(viewerFake, outerPath, 'SignalLinks', 'Mappings', []);
      // Remove ONLY the nested placement, through the production route without a binding id.
      disposePlacedRoot({ registry: r.registry, signalStore: r.store, drives: [axis.drive, sibling.drive], emit: () => {}, markRenderDirty: () => {}, signalBindingManager: manager } as never, nested);
      hooks.mockClear(); // hooks up to the removal belong to the live binding of the then-present instance
      // The manager's map keeps only registrations of instances that are still present (the sibling's).
      for (const registrations of registrationsOf().values()) for (const { node } of registrations) expect(node.parent).not.toBeNull();
    }
    claimLiveControl('Destination', 'interface:d'); // D: no removed instance is reached
    expect(removedDrives.every(drive => !drive.liveControlled)).toBe(true);
    expect(hooks).not.toHaveBeenCalled();
    claimLiveControl('Speed', 'interface:e'); // E: the sibling under the same ancestor key still responds
    expect(sibling.drive.liveControlled).toBe(true);
    expect([...registrationsOf().values()].flat().length).toBeGreaterThan(0);
  });

  it('also applies inspector live enum edits through the attached component', async () => {
    const r = rig('Model'); const iface = await r.adapter(); iface.push({ Position: 1 });
    const path = NodeRegistry.computeNodePath(r.component.node);
    applyLiveEdit(r.viewer, path, 'ConnectionMode', 'Takeover', 'Signal');
    expect(r.controller.takeoverScope).toBe('Signal');
    expect(r.host.connectionState).toBe('Disconnected');
    expect(r.drive.liveControlled).toBe(true);
    applyLiveEdit(r.viewer, path, 'ConnectionMode', 'Takeover', 'Model');
    expect(r.controller.takeoverScope).toBe('Model');
    expect(r.host.connectionState).toBe('Connected');
    expect(r.drive.liveControlled).toBe(false);
  });
});
