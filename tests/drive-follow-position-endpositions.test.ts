// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { clearLiveControl } from '../src/core/engine/rv-live-control';
import { resolveBindableSlots } from '../src/core/engine/rv-binding-slot-resolver';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { AABB } from '../src/core/engine/rv-aabb';

const DT = 0.02;
const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  clearLiveControl();
});

/** Resolved runtime slots, as in drive-follow-speed-switch.test.ts. No GLB or viewer required. */
function makeRig({
  wired = true, enable = false, direction = DriveDirection.LinearX,
  settings = {}, start = 0,
}: {
  wired?: boolean; enable?: boolean; direction?: DriveDirection;
  settings?: Partial<RVDriveFollowPosition>; start?: number;
} = {}) {
  const scene = new Scene();
  const root = new Object3D();
  root.name = 'Root';
  scene.add(root);
  const node = new Object3D();
  node.name = 'Axis';
  node.userData.realvirtual = { Drive: { Direction: direction }, Drive_FollowPosition: {} };
  root.add(node);
  const registry = new NodeRegistry();
  const path = NodeRegistry.computeNodePath(node);
  registry.registerNode(path, node);
  const store = new SignalStore();
  for (const [slot, type, value] of [
    ['Position', 'PLCOutputFloat', start], ['CurrentPosition', 'PLCInputFloat', 0],
    ['InHome', 'PLCInputBool', false], ['InWork', 'PLCInputBool', false],
    ['Enable', 'PLCOutputBool', true],
  ] as const) store.register(slot, `${path}/${slot}`, value, type);
  store.buildIndex();
  const drive = new RVDrive(node);
  drive.Direction = direction;
  drive.StartPosition = start;
  drive.initDrive();
  registry.register('Drive', path, drive);
  const follow = new RVDriveFollowPosition(node);
  if (wired) {
    follow.Position = `${path}/Position`;
    follow.CurrentPosition = `${path}/CurrentPosition`;
    follow.InHome = `${path}/InHome`;
    follow.InWork = `${path}/InWork`;
  }
  if (enable) follow.Enable = `${path}/Enable`;
  Object.assign(follow, settings);
  const reapply = new SignalReapplyRegistry();
  follow.init({ registry, signalStore: store, scene, root, transportManager: new RVTransportManager(), reapply });
  registry.register('Drive_FollowPosition', path, follow);
  disposers.push(() => follow.dispose());
  const manager = new SignalBindingManager(store, registry);
  manager.holdMs = 0;
  disposers.push(() => manager.dispose());
  return { store, registry, node, path, drive, follow, manager, reapply };
}

function bind(rig: ReturnType<typeof makeRig>, slot: string, value: boolean | number, type: string) {
  const name = `PLC.${slot}`;
  rig.store.register(name, `__iface__/${name}`, value, type);
  rig.store.registerSignalProvider({ interfaceId: 'plc', signal: name }, true);
  const resolved = resolveBindableSlots(rig.node, rig.store, rig.registry).find((entry) => entry.slot === slot);
  if (!resolved || resolved.kind === 'unavailable') throw new Error(`Missing bindable slot ${slot}`);
  rig.manager.bind('axis', rig.node, {
    kind: resolved.kind, componentPath: resolved.componentPath,
    slot, signal: name, interfaceId: 'plc',
    direction: type.startsWith('PLCOutput') ? 'plcOutput' : 'plcInput', enabled: true,
  });
  expect(rig.manager.getBindingLiveness('axis', slot, resolved.componentPath)).toBe('live');
  return name;
}

describe('Drive_FollowPosition end positions (plan-2324 Phase 0)', () => {
  it('empty additions preserve scaled position/feedback and create no signals or motion commands', () => {
    const rig = makeRig({ settings: { InHome: null, InWork: null, Scale: 2, Offset: 10, CurrentPositionScale: 3 } });
    const signalCount = rig.store.getAll().size;
    rig.store.set('Position', 25);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(60);
    expect(rig.store.getFloat('CurrentPosition')).toBe(75);
    expect(rig.drive.isRunning).toBe(false);
    expect(rig.drive.positionClaimedThisTick).toBe(true);
    expect(rig.store.getAll().size).toBe(signalCount);
    expect(rig.store.getBool('InHome')).toBe(false);
    expect(rig.store.getBool('InWork')).toBe(false);
  });

  it('an entirely unwired follower leaves authored jog motion available', () => {
    const rig = makeRig({ wired: false });
    rig.drive.jogForward = true;
    rig.drive.targetSpeed = 100;
    rig.drive.update(DT);
    // Unity's jog integrates the previous tick's speed before computing the
    // next speed. Starting from rest primes speed on the first tick.
    expect(rig.drive.currentPosition).toBe(0);
    expect(rig.drive.currentSpeed).toBe(100);
    expect(rig.drive.positionClaimedThisTick).toBe(false);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBeCloseTo(100 * DT);
    expect(rig.drive.positionClaimedThisTick).toBe(false);
  });

  it('refreshes edited end-position windows on an idle drive without a position command', () => {
    const rig = makeRig({ settings: { Position: null, WorkPosition: 100 } });
    expect(rig.store.getBool('InHome')).toBe(true);
    rig.follow.HomePosition = 10;
    rig.follow.WorkPosition = 0;
    rig.drive.update(DT);
    expect(rig.store.getBool('InHome')).toBe(false);
    expect(rig.store.getBool('InWork')).toBe(true);
    expect(rig.drive.positionClaimedThisTick).toBe(false);
  });

  it.each([DriveDirection.LinearX, DriveDirection.RotationZ])('uses inclusive windows on %s in raw Drive units', (direction) => {
    const rig = makeRig({ direction, settings: { HomePosition: 10, WorkPosition: 20, Scale: 2, Offset: 10 } });
    const homeEdges: boolean[] = [];
    const workEdges: boolean[] = [];
    rig.store.subscribe('InHome', (v) => homeEdges.push(v === true));
    rig.store.subscribe('InWork', (v) => workEdges.push(v === true));
    for (const [position, home, work] of [
      [9.499, false, false], [9.5, true, false], [10.5, true, false], [10.501, false, false],
      [19.499, false, false], [19.5, false, true], [20.5, false, true], [20.501, false, false],
    ] as const) {
      rig.store.set('Position', (position - 10) / 2);
      rig.drive.update(DT);
      expect(rig.store.getBool('InHome'), `position ${position}`).toBe(home);
      expect(rig.store.getBool('InWork'), `position ${position}`).toBe(work);
      expect(rig.follow.readFeedbackSlot('InHome')).toBe(home);
      expect(rig.follow.readFeedbackSlot('InWork')).toBe(work);
    }
    expect(homeEdges).toEqual([true, false]);
    expect(workEdges).toEqual([true, false]);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('invalid tolerance %s never asserts end positions', (tolerance) => {
    const rig = makeRig({ settings: { PositionTolerance: tolerance } });
    rig.drive.update(DT);
    expect(rig.store.getBool('InHome')).toBe(false);
    expect(rig.follow.readFeedbackSlot('InWork')).toBe(false);
    // Invalid authored configuration is not silently rewritten.
    expect(rig.follow.PositionTolerance).toBe(tolerance);
  });

  it('publishes endpoints from the final pose during playback and immediately after reset', () => {
    const rig = makeRig({ settings: { WorkPosition: 100 } });
    rig.store.set('Position', 100);
    rig.drive.update(DT);
    expect(rig.store.getBool('InWork')).toBe(true);
    rig.drive.positionOverwrite = true;
    rig.drive.currentPosition = 50;
    rig.drive.update(DT);
    expect(rig.store.getBool('InHome')).toBe(false);
    expect(rig.store.getBool('InWork')).toBe(false);
    rig.drive.reset();
    expect(rig.store.getBool('InHome')).toBe(true);
    expect(rig.store.getBool('InWork')).toBe(false);
    // Unchanged held command still works on the first tick of the new run.
    rig.reapply.reapplyAll();
    rig.drive.update(DT);
    expect(rig.store.getBool('InWork')).toBe(true);
  });

  it.each([false, true])('binds both feedback slots and replays after reconnect (wired=%s)', (wired) => {
    const rig = makeRig({ wired, settings: { WorkPosition: 100 } });
    const slots = resolveBindableSlots(rig.node, rig.store, rig.registry);
    for (const slot of ['InHome', 'InWork']) {
      expect(slots).toContainEqual(expect.objectContaining({
        slot, kind: wired ? 'mapped-signal' : 'direct-feedback', direction: 'plcInput',
      }));
    }
    bind(rig, 'InHome', false, 'PLCInputBool');
    bind(rig, 'InWork', false, 'PLCInputBool');
    bind(rig, 'Position', 100, 'PLCOutputFloat');
    rig.manager.tick(DT);
    rig.drive.update(DT);
    expect(rig.store.getBool('PLC.InWork')).toBe(true);
    expect(rig.store.getBool('PLC.InHome')).toBe(false);
    rig.drive.reset();
    expect(rig.store.getBool('PLC.InHome')).toBe(true);
    expect(rig.store.getBool('PLC.InWork')).toBe(false);
    rig.store.set('PLC.Position', 0);
    rig.manager.tick(DT);
    rig.drive.update(DT);
    rig.store.setSignalProviderConnected({ interfaceId: 'plc' }, false);
    rig.manager.tick(DT);
    rig.drive.update(DT);
    rig.store.set('PLC.InHome', false);
    rig.store.set('PLC.InWork', true);
    const homeEdge = vi.fn();
    const workEdge = vi.fn();
    disposers.push(rig.store.subscribe('InHome', homeEdge), rig.store.subscribe('InWork', workEdge));
    rig.store.setSignalProviderConnected({ interfaceId: 'plc' }, true);
    rig.manager.tick(DT);
    // No component edge: the binding must replay the held feedback on reconnect.
    expect(rig.store.getBool('PLC.InHome')).toBe(true);
    expect(rig.store.getBool('PLC.InWork')).toBe(false);
    expect(homeEdge).not.toHaveBeenCalled();
    expect(workEdge).not.toHaveBeenCalled();
    rig.drive.update(DT);
    expect(rig.store.getBool('PLC.InHome')).toBe(true);
    expect(rig.store.getBool('PLC.InWork')).toBe(false);
  });

  it('notifies direct feedback listeners after a position update and releases them on dispose', () => {
    const rig = makeRig({ wired: false, settings: { WorkPosition: 100 } });
    const listener = vi.fn();
    rig.follow.addFeedbackListener(listener);
    rig.follow.commandPosition(100);
    rig.drive.update(DT);
    expect(listener).toHaveBeenCalledOnce();
    expect(rig.follow.readFeedbackSlot('InWork')).toBe(true);
    rig.follow.removeFeedbackListener(listener);
    rig.drive.update(DT);
    expect(listener).toHaveBeenCalledOnce();
    rig.follow.dispose();
    expect(rig.drive.driveBehaviors).not.toContain(rig.follow);
    expect(() => rig.follow.readFeedbackSlot('Unknown')).toThrow('Unknown feedback slot');
  });
});

describe('Drive_FollowPosition signed transport and enable', () => {
  function belt(rig: ReturnType<typeof makeRig>) {
    rig.drive.isTransportSurface = true;
    const surface = new RVTransportSurface(rig.node, AABB.fromHalfSize(rig.node, new Vector3(2, 0.1, 0.5)));
    surface.TransportDirection.copy(rig.drive.getAxis());
    surface.drive = rig.drive;
    surface.reapplyConfig();
    surface.initTransport();
    const part = new RVMovingUnit(new Object3D(), 'test-source', new Vector3(0.05, 0.05, 0.05));
    return { surface, part };
  }

  it.each(['positioning', 'playback'] as const)('transports forward/backward/reversal after negative %s', (previous) => {
    const rig = makeRig({ wired: false });
    const { surface, part } = belt(rig);
    if (previous === 'positioning') {
      rig.drive.targetSpeed = 100;
      rig.drive.startMove(-100);
      rig.drive.update(DT);
      expect(rig.drive.signedSpeed).toBeLessThan(0);
      rig.drive.stop();
    } else {
      rig.drive.positionOverwrite = true;
      rig.drive.currentPosition = -10;
      rig.drive.update(DT);
      // plan-2645 P1: the first overwrite sample primes the baseline at zero speed.
      // A second sample establishes real negative playback before the follower takes over.
      expect(rig.drive.signedSpeed).toBe(0);
      rig.drive.currentPosition = -20;
      rig.drive.update(DT);
      expect(rig.drive.signedSpeed).toBeLessThan(0);
      rig.drive.positionOverwrite = false;
    }
    for (const delta of [2, -3, 4, 0]) {
      rig.follow.commandPosition(rig.drive.currentPosition + delta);
      rig.drive.update(DT);
      expect(rig.drive.currentSpeed).toBeCloseTo(delta / DT);
      expect(rig.drive.signedSpeed).toBeCloseTo(delta / DT);
      expect(surface.speed).toBeCloseTo(delta / DT);
      const before = part.getPosition().clone();
      surface.transportMU(part, DT);
      // Unity LinearX uses glTF -X, from the shared drive direction table.
      expect(part.getPosition().clone().sub(before).dot(rig.drive.getAxis())).toBeCloseTo(delta / 1000);
    }
  });

  it.each([false, true])('Enable holds live and forced setpoints for servo and belt (belt=%s)', (asBelt) => {
    const rig = makeRig({ enable: true });
    const transport = asBelt ? belt(rig) : null;
    // A live component's wired but unmapped controls are neutralized by the
    // manager. Bind Enable too so its explicit level drives this interlock.
    bind(rig, 'Enable', true, 'PLCOutputBool');
    bind(rig, 'Position', 20, 'PLCOutputFloat');
    rig.manager.tick(DT);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(20);
    rig.store.set('PLC.Enable', false);
    rig.store.set('PLC.Position', 40);
    rig.manager.tick(DT);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(20);
    rig.store.forceSignal('Position', 80);
    rig.manager.tick(DT);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(20);
    expect(rig.drive.signedSpeed).toBe(0);
    expect(rig.store.getFloat('CurrentPosition')).toBe(20);
    if (transport) {
      const before = transport.part.getPosition().clone();
      transport.surface.transportMU(transport.part, DT);
      expect(transport.part.getPosition().distanceTo(before)).toBe(0);
    }
    rig.store.set('PLC.Enable', true);
    rig.manager.tick(DT);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(80);
    expect(rig.drive.signedSpeed).toBeGreaterThan(0);
  });

  it('direct Enable holds direct position commands and neutralizes to always enabled', () => {
    const rig = makeRig({ wired: false });
    bind(rig, 'Position', 25, 'PLCOutputFloat');
    bind(rig, 'Enable', false, 'PLCOutputBool');
    rig.manager.tick(DT);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(0);
    rig.store.set('PLC.Position', 50);
    rig.manager.tick(DT);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(0);
    rig.store.set('PLC.Enable', true);
    rig.manager.tick(DT);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(50);
    rig.follow.commandEnable(false);
    rig.follow.commandPosition(75);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(50);
    rig.follow.neutralizeEnable();
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(75);
  });

  it('re-applies unchanged wired Enable after reset/reconnect and unsubscribes on dispose', () => {
    const rig = makeRig({ enable: true });
    expect(rig.reapply.size).toBe(1);
    rig.store.set('Enable', false);
    rig.store.set('Position', 50);
    rig.drive.reset();
    rig.reapply.reapplyAll();
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(0);
    rig.store.set('Enable', true);
    rig.reapply.reapplyAll();
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(50);
    rig.follow.dispose();
    expect(rig.reapply.size).toBe(0);
  });

  it('keeps an unresolved Enable enabled until an explicit false command', () => {
    const rig = makeRig({ settings: { Enable: 'missing-enable-signal' } });
    rig.store.set('Position', 20);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(20);
    rig.drive.reset();
    rig.reapply.reapplyAll();
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(20);
    rig.follow.commandEnable(false);
    rig.store.set('Position', 40);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(20);
    rig.follow.neutralizeEnable();
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(40);
  });
});
