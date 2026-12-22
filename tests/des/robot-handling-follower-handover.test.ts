// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2404 Phase 2c, stage 2, R2-4: the DES RobotHandling claims the REAL robot axes for its cycle tween and takes part
 * in the same robot-motion lifecycle (epoch acquire/release) as an IK path or an editor motion. A bound local
 * Drive_FollowPosition on such an axis is suspended during the cycle and holds the reached pose afterwards (C3); a DES
 * restore re-acquires without starting a hold (R2-2); a paused IK path stays an owner while RobotHandling holds the axes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { DESRunner } from '@rv/plugins/des/des-runner';
import type { MaterialFlowAdapter } from '@rv/plugins/des/material-flow-adapter';
import { RobotHandling } from '@rv/plugins/des/material-flow/RobotHandling';
import { _resetDesHookCache } from '@rv/plugins/des/des-hook-adapter';
import type { DESMU } from '@rv/plugins/des/rv-des-mu';
import { resetDESMUCounter } from '@rv/plugins/des/rv-des-mu';
import { createSelf, type MaterialFlowSelf, type MU, type Port } from '../../src/core/material-flow/material-flow-self';
import { defineMaterialFlow, type MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { createBindContext, type BindContextHost, type KinematicsSpec } from '../../src/core/behavior-runtime';
import { EventEmitter } from '../../src/core/rv-events';
import { ContextMenuStore } from '../../src/core/hmi/context-menu-store';
import { testAddressRegistry } from '../helpers/test-address-registry';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { registerRobotDocument, registerRobotNode, robotRef } from '../helpers/robot-document';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import { RVDrive, DriveDirection } from '../../src/core/engine/rv-drive';
import { RVRobotIK } from '../../src/core/engine/rv-robot-ik';
import { RVIKTarget } from '../../src/core/engine/rv-ik-target';
import { RVIKPath } from '../../src/core/engine/rv-ik-path';
import { RVDriveFollowPosition } from '../../src/core/engine/rv-drive-follow-position';
import { axisOwner, releaseAllAxes } from '../../src/core/engine/rv-axis-ownership';
import { getProblems, resetProblemsForTests } from '../../src/core/hmi/problems-store';
import { activate as activateRobotTools } from '../../src/features/robot-quick-program.body';
import type { RVViewer } from '../../src/core/rv-viewer';
import { CoreSubsystems, type CoreSubsystemsHost } from '../../src/core/engine/rv-core-subsystems';
import { DesSnapshotBlockers } from '../../src/core/material-flow/des-snapshot-blockers';

beforeEach(() => {
  _resetDesHookCache(); resetDESMUCounter();
});
afterEach(() => { releaseAllAxes(); resetProblemsForTests(); vi.restoreAllMocks(); });

const Collector = defineMaterialFlow<MaterialFlowSelf>({
  type: 'RobotFollowerCollector', kind: 'storage',
  schema: { MaxCapacity: { type: 'number', default: 20 } },
  capacity: (self) => self.prop.MaxCapacity as number,
  continuous: {}, des: { onAccept: () => true },
});
const RobotDefinition = RobotHandling as unknown as MaterialFlowDefinition;
const SET = 5;

interface HarnessOptions {
  /** Production-faithful (R2-4 decision (b)): core subsystems with the core.ik participant, the snapshot blockers and
   *  addressed drives - as a real DES model. Without it: the unaddressed epoch-mechanics harness without snapshot blockers. */
  production?: boolean;
  /** false: no follower on A1 (a twin run whose capture is not blocked). */
  follower?: boolean;
  /** A block bound BEFORE the station whose setup throws while `fail` is set: a failed (re)start (fix round 2 #1). */
  startGate?: { fail: boolean };
}

function harness(runningPath = false, options: HarnessOptions = {}) {
  const root = new Object3D(); root.name = 'Scene';
  const robotNode = new Object3D(); robotNode.name = 'Robot'; root.add(robotNode);
  const tcp = new Object3D(); tcp.name = 'TCP'; robotNode.add(tcp);
  const registry = new NodeRegistry(), store = new SignalStore();
  registry.registerNode('Robot', robotNode); registry.registerNode('Robot/TCP', tcp);
  const drives = [0, 1].map(i => {
    const node = new Object3D(); node.name = `A${i + 1}`; robotNode.add(node);
    const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationZ; drive.TargetSpeed = 90; drive.initDrive();
    registry.registerNode(`Robot/A${i + 1}`, node);
    registry.register('Drive', `Robot/A${i + 1}`, drive);
    // The follower resolves its drive at its own computed node path.
    registry.register('Drive', NodeRegistry.computeNodePath(node), drive);
    return drive;
  });
  registerRobotDocument(registry, root);
  robotNode.userData.realvirtual.RobotIK = {
    Axis: drives.map(d => robotRef(registry, d.node, 'realvirtual.Drive')),
    TCP: { address: registry.getAddressForNode(tcp)! },
  };
  const robot = new RVRobotIK(robotNode);
  robot.init({ registry, signalStore: store } as unknown as ComponentContext);
  registry.register('RobotIK', 'Robot', robot);
  const paths: Record<string, string> = {};
  for (const [key, axis] of Object.entries({ home: [0, 0], approachPick: [10, 20], pick: [30, 40], approachPlace: [50, 60], place: [70, 80] })) {
    const node = new Object3D(); node.name = key; robotNode.add(node);
    const target = new RVIKTarget(node); target.AxisPos = [...axis];
    registerRobotNode(registry, node, `target-${key}`); registry.register('IKTarget', `Robot/${key}`, target);
    paths[key] = `Robot/${key}`;
  }
  // The IK lifecycle port (pathMotion) arrives with the RobotIK feature.
  activateRobotTools({ getPlugin: () => ({}), registry } as unknown as RVViewer);
  let path: RVIKPath | null = null;
  if (runningPath) {
    const pathNode = new Object3D(); pathNode.name = 'ActivePath'; robotNode.add(pathNode);
    registerRobotNode(registry, pathNode, 'active-path');
    pathNode.userData.realvirtual.IKPath = { Path: [robotRef(registry, registry.getNodeExact(paths.pick)!, 'realvirtual.IKTarget')] };
    path = new RVIKPath(pathNode);
    path.init({ registry, signalStore: store, root: robotNode } as unknown as ComponentContext);
    registry.register('IKPath', 'Robot/ActivePath', path);
  }

  // A local follower on axis A1, bound to a signal the simulation itself writes.
  store.register('A1Set', 'Signals/A1Set', SET, 'PLCOutputFloat');
  const follower = new RVDriveFollowPosition(drives[0].node);
  follower.Position = 'Signals/A1Set';
  if (options.follower !== false) follower.init({ registry, signalStore: store, root, scene: root } as unknown as ComponentContext);

  const events = new EventEmitter<Record<string, unknown>>();
  const host = { signalStore: store, on: (e: string, cb: (...a: unknown[]) => void) => events.on(e, cb as never),
    contextMenu: new ContextMenuStore(), drives, registry, desAddresses: options.production ? testAddressRegistry(root) : testAddressRegistry(), getPlugin: () => undefined,
    // CoreSubsystemsHost (cycle-runner-fixture): the production IK path replay and drive loop when `core` is set.
    isConnected: false, playback: null, logicEngine: null, ikPaths: path ? [path] : [], replayRecordings: [],
    transportManager: null, tankFillManager: null, pipeFlowManager: null, lampManager: null, energyChainManager: null,
    collisionManager: null, gizmoManager: { tick: () => false }, markRenderDirty: () => {}, markShadowsDirty: () => {},
    ...(options.production ? { snapshotBlockers: new DesSnapshotBlockers() } : {}),
  } as unknown as BindContextHost & CoreSubsystemsHost;
  const core = options.production ? new CoreSubsystems(host) : undefined;
  const runner = new DESRunner(core ? { core } : undefined);
  const bind = (def: MaterialFlowDefinition, name: string, config: Record<string, unknown>) => {
    const node = new Object3D(); node.name = name; root.add(node);
    let adapter!: MaterialFlowAdapter;
    const accum: KinematicsSpec = {};
    const { ctx, handle } = createBindContext(node, host, accum);
    const self = createSelf(ctx, def, {
      mode: 'des', scheduler: runner.makeScheduler(def, () => adapter.entityId),
      mus: () => adapter?.heldMUs as unknown as ReadonlyArray<MU> ?? [],
      reservedLoad: () => adapter?.reservedLoad ?? 0,
      downstreamFreeCapacity: (port) => adapter.downstreamFreeCapacity(port),
      reserveDownstream: (n, port, carrier) => adapter.reserveDownstream(n, port, carrier),
      reservation: (id) => adapter.reservation(id),
      canAcceptDownstream: (mu, port?: Port) => adapter.nextComponents.some(c => (!port || c.node === port.ownerRoot) && c.canAccept(mu as DESMU)),
      onTransfer: (mu) => runner.makeTransfer(adapter)(mu),
      spawnMU: (templateId) => runner.createMU(templateId),
      onStatState: (state) => adapter.setState(state),
      local: (() => { const make = def.state ?? def.local; return make ? make() : undefined; })(),
    });
    Object.assign(self.prop, config);
    // Scene-bound like a discovered instance: runner disposal / rebind dispose its bind context (onDispose callbacks).
    adapter = runner.addInstance(def, self, node, { dispose: () => handle.dispose(), signals: [] }, { desId: node.name + '@' + def.type });
    return { self, adapter, node };
  };
  const gate = options.startGate;
  const StartGate = defineMaterialFlow<MaterialFlowSelf>({ type: 'RobotFollowerStartGate', kind: 'storage', schema: {},
    capacity: () => 1, setup() { if (gate?.fail) throw new Error('start gate failed'); }, continuous: {}, des: { onAccept: () => false } });
  if (gate) bind(StartGate as unknown as MaterialFlowDefinition, 'AStartGate', {});
  const station = bind(RobotDefinition, 'RobotStation', { mode: 'transfer', batchSize: 1, timePerPick: 1, timePerCycle: 2,
    pickFilter: 'part', removeEmptyCarriers: false, maxWaitTime: 0, robotRef: 'Robot', waypointHome: paths.home,
    waypointPick: paths.pick, waypointPlace: paths.place, waypointApproachPick: paths.approachPick,
    waypointApproachPlace: paths.approachPlace, moveTimeToPick: 1, moveTimePickToPlace: 2, moveTimeToHome: 1 });
  const collector = bind(Collector, 'Collector', { MaxCapacity: 50 });
  station.adapter.nextComponents = [collector.adapter];
  collector.adapter.previousComponents = [station.adapter];
  runner.start([...(gate ? [StartGate as unknown as MaterialFlowDefinition] : []), RobotDefinition, Collector], { root, host });

  /** The production drive loop after a DES step (real RVDrive.update()). */
  const driveTick = () => { for (const d of drives) d.update(0.01); };
  const accept = () => {
    const mu = runner.createMU(); mu.carrierType = 'part';
    expect(station.adapter.acceptMU(mu)).toBe(true);
  };
  return { runner, registry, drives, follower, store, path, station, collector, driveTick, accept, robot,
    dispose() { follower.dispose(); path?.dispose(); runner.dispose(); core?.dispose(); robot.dispose(); } };
}

describe('R2-4: RobotHandling takes part in the robot-motion lifecycle', () => {
  it('claim: the follower is suspended for the whole cycle; release: it holds the reached pose until the next accepted write', () => {
    const h = harness(), a1 = h.drives[0];
    h.driveTick();
    expect(a1.currentPosition).toBe(SET);
    h.accept();
    expect(a1.robotMotion?.owners.size).toBe(1);
    h.runner.tick(1.5); h.runner.lateTick(0); h.driveTick();
    expect(h.follower.handoverHold).toBe(false);
    expect(a1.positionClaimedThisTick).toBe(false);
    h.runner.tick(3); h.runner.lateTick(0);
    expect(h.collector.adapter.currentLoad).toBe(1);
    expect(a1.robotMotion!.owners.size).toBe(0);
    const reached = a1.currentPosition;
    expect(reached).toBe(0); // home
    h.driveTick(); h.driveTick();
    // C3: no jump back to the stale setpoint after the cycle.
    expect(a1.currentPosition).toBe(reached);
    expect(h.follower.handoverHold).toBe(true);
    h.store.set('A1Set', SET); h.driveTick();
    expect(a1.currentPosition).toBe(SET);
    h.dispose();
  });

  it('epoch mechanics, without snapshot blockers: restore mid-cycle re-acquires without a hold; the cycle end hands over as in the uninterrupted run', () => {
    const h = harness(), a1 = h.drives[0];
    h.driveTick();
    h.accept();
    h.runner.tick(1); h.runner.lateTick(0);
    const snapshot = JSON.parse(h.runner.snapshotJson());
    h.runner.tick(5); h.runner.lateTick(0);
    expect(a1.robotMotion!.owners.size).toBe(0);
    h.runner.restoreFull(snapshot);
    // The restored cycle owns the axes again; the restore itself is no handover.
    expect(a1.robotMotion!.owners.size).toBe(1);
    h.driveTick();
    expect(h.follower.handoverHold).toBe(false);
    expect(h.follower.handoverPending).toBe(false);
    h.runner.tick(5); h.runner.lateTick(0);
    expect(a1.robotMotion!.owners.size).toBe(0);
    h.driveTick(); h.driveTick();
    expect(a1.currentPosition).toBe(0);
    expect(h.follower.handoverHold).toBe(true);
    h.dispose();
  });

  it('a paused IK path stays an owner while RobotHandling holds the axes; the follower writes only after both released', () => {
    const h = harness(true), a1 = h.drives[0];
    h.driveTick();
    h.path!.startPath();
    expect(h.path!.PathIsActive).toBe(true);
    h.accept();
    expect(h.path!.getLiveState().OwnershipPaused).toBe(true);
    expect(a1.robotMotion!.owners.size).toBe(2);
    h.runner.tick(5); h.runner.lateTick(0);
    // RobotHandling released; the paused path is still the owner: the follower keeps out.
    expect(a1.robotMotion!.owners.size).toBe(1);
    h.store.set('A1Set', 9); h.driveTick();
    expect(a1.currentPosition).not.toBe(9);
    h.path!.cancel();
    h.driveTick();
    expect(h.follower.handoverHold).toBe(true);
    h.store.set('A1Set', 9); h.driveTick();
    expect(a1.currentPosition).toBe(9);
    h.dispose();
  });

  it('epoch mechanics, without snapshot blockers: restore with RobotHandling AND a paused IK path: both owners come back, no hold; the hand-back runs as uninterrupted', () => {
    const h = harness(true), a1 = h.drives[0];
    h.driveTick();
    h.path!.startPath();
    h.accept();
    expect(a1.robotMotion!.owners.size).toBe(2);
    h.runner.tick(1); h.runner.lateTick(0);
    const snapshot = JSON.parse(h.runner.snapshotJson());
    h.runner.tick(5); h.runner.lateTick(0);
    expect(a1.robotMotion!.owners.size).toBe(1);
    h.runner.restoreFull(snapshot);
    expect(h.path!.getLiveState().OwnershipPaused).toBe(true);
    expect(a1.robotMotion!.owners.size).toBe(2);
    h.driveTick();
    expect(h.follower.handoverHold).toBe(false);
    expect(h.follower.handoverPending).toBe(false);
    h.runner.tick(5); h.runner.lateTick(0);
    // RobotHandling released again; the paused path still owns the axis - the follower keeps out.
    expect(a1.robotMotion!.owners.size).toBe(1);
    h.store.set('A1Set', 9); h.driveTick();
    expect(a1.currentPosition).not.toBe(9);
    h.path!.cancel(); h.driveTick();
    expect(h.follower.handoverHold).toBe(true);
    h.store.set('A1Set', 9); h.driveTick();
    expect(a1.currentPosition).toBe(9);
    h.dispose();
  });

  it('mid-cycle mode switch DES -> continuous (suspend): the cycle owner is released and retired, the follower resumes', () => {
    const h = harness(), a1 = h.drives[0];
    h.driveTick();
    h.accept();
    h.runner.tick(1); h.runner.lateTick(0);
    expect(a1.robotMotion!.owners.size).toBe(1);
    h.runner.suspend();
    expect(a1.robotMotion!.owners.size).toBe(0);
    expect(h.drives.every(d => !d.positionOverwrite)).toBe(true);
    h.driveTick();
    // Leaving DES is no handover: no hold, the follower follows its input again.
    expect(h.follower.handoverHold).toBe(false);
    expect(a1.currentPosition).toBe(SET);
    h.dispose();
  });

  it('fix round 2 #1: a standalone clear mid-cycle releases and retires the cycle owner; the follower follows (no hold)', () => {
    const h = harness(), a1 = h.drives[0];
    h.driveTick();
    h.accept();
    h.runner.tick(1); h.runner.lateTick(0);
    expect(a1.robotMotion!.owners.size).toBe(1);
    h.runner.clearMUs();
    expect(a1.robotMotion!.owners.size).toBe(0);
    expect(h.drives.every(d => !d.positionOverwrite)).toBe(true);
    h.driveTick();
    expect(h.follower.handoverHold).toBe(false);
    expect(a1.currentPosition).toBe(SET);
    h.dispose();
  });

  it('fix round 2 #1: a failed restart (setup throws, the cleanup clear rethrows) leaves no cycle owner; the follower resumes', () => {
    const gate = { fail: false };
    const h = harness(false, { startGate: gate }), a1 = h.drives[0];
    h.driveTick();
    h.accept();
    h.runner.tick(1); h.runner.lateTick(0);
    expect(a1.robotMotion!.owners.size).toBe(1);
    gate.fail = true;
    expect(() => h.runner.reset()).toThrow('start gate failed');
    // No further lifecycle call: the clear of the failed start already released and retired the owner.
    expect(a1.robotMotion!.owners.size).toBe(0);
    h.driveTick();
    expect(h.follower.handoverHold).toBe(false);
    expect(a1.currentPosition).toBe(SET);
    gate.fail = false;
    h.dispose();
  });

  /** Everything a refused capture or restore must leave untouched (deep-equal before/after). */
  function observable(h: ReturnType<typeof harness>) {
    return { pos: h.drives.map(d => d.currentPosition), overwrite: h.drives.map(d => d.positionOverwrite),
      owners: h.drives.map(d => d.robotMotion?.owners.size ?? 0), epochs: h.drives.map(d => d.robotMotion?.epoch ?? 0),
      claims: h.drives.map(d => axisOwner(d) !== null), hold: h.follower.handoverHold, pending: h.follower.handoverPending,
      holdPosition: h.follower.holdPosition, active: h.path?.PathIsActive ?? null, cycle: JSON.stringify(h.station.self.prop.cycle),
      load: h.collector.adapter.currentLoad };
  }

  it('production (R2-4 (b)): capture and restore with RobotHandling + a bound follower are refused by name, nothing changes', () => {
    const twin = harness(false, { production: true, follower: false });
    twin.accept();
    twin.runner.tick(1); twin.runner.lateTick(0);
    // The same model without the follower captures: the refusal below is the follower on a DES-owned axis.
    const snapshot = JSON.parse(twin.runner.snapshotJson());
    twin.dispose();
    const h = harness(false, { production: true });
    h.driveTick();
    h.accept();
    h.runner.tick(1); h.runner.lateTick(0);
    expect(getProblems().some(p => p.code === 'des-tick-ownership-conflict')).toBe(true);
    const before = observable(h);
    expect(() => h.runner.snapshotJson()).toThrow(/des-snapshot-unsupported-component: .*des\.tick-ownership: tick ownership conflict/);
    expect(observable(h)).toEqual(before);
    expect(() => h.runner.restoreFull(snapshot)).toThrow(/des-snapshot-unsupported-component: .*des\.tick-ownership: tick ownership conflict/);
    expect(observable(h)).toEqual(before);
    h.dispose();
  });

  it('production (R2-4 (b)): with a paused IK path, capture is refused by name by core.ik as well, nothing changes', () => {
    const h = harness(true, { production: true });
    h.driveTick();
    h.path!.startPath();
    h.accept();
    expect(h.path!.getLiveState().OwnershipPaused).toBe(true);
    h.runner.tick(1); h.runner.lateTick(0);
    const before = observable(h);
    expect(() => h.runner.snapshotJson()).toThrow(/IK path #ActivePath is paused by an axis owner/);
    expect(observable(h)).toEqual(before);
    h.dispose();
  });
  it('fix round 3: RobotIK.Axis edited during a cycle - clear releases exactly the acquired drives', () => {
    const h = harness(), [a1, a2] = h.drives;
    h.driveTick();
    h.accept();
    h.runner.tick(1); h.runner.lateTick(0);
    expect(a1.robotMotion!.owners.size).toBe(1);
    expect(a2.robotMotion!.owners.size).toBe(1);
    // Edit the axis membership: A1 leaves the robot (its CURRENT drives no longer contain A1).
    h.robot.node.userData.realvirtual.RobotIK.Axis = [robotRef(h.registry, a2.node, 'realvirtual.Drive')];
    h.robot.reapplyConfig();
    expect(h.robot.getAxisDrives()).not.toContain(a1);
    expect(h.robot.getAxisDrives()[0]).toBe(a2);
    h.runner.clearMUs();
    expect(a1.robotMotion!.owners.size).toBe(0);
    expect(a2.robotMotion!.owners.size).toBe(0);
    h.driveTick();
    expect(h.follower.handoverHold).toBe(false);
    expect(a1.currentPosition).toBe(SET);
    h.dispose();
  });

  it('runner disposal mid-cycle (model clear) releases the cycle owner', () => {
    const h = harness(), a1 = h.drives[0];
    h.driveTick();
    h.accept();
    h.runner.tick(1); h.runner.lateTick(0);
    expect(a1.robotMotion!.owners.size).toBe(1);
    h.runner.dispose();
    expect(a1.robotMotion!.owners.size).toBe(0);
    h.follower.dispose();
  });
});
