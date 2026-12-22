// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { storageTransferFixture } from './storage-transfer-fixture';
import { RVDrive, DriveDirection } from '../../src/core/engine/rv-drive';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { axisOwner, claimAxes, releaseAxes, AxisOwnershipError } from '../../src/core/engine/rv-axis-ownership';
import { CommandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../../src/plugins/sim-controller/sim-commands';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { DESMU } from '../../src/plugins/des/rv-des-mu';
import { getProblems } from '../../src/core/hmi/problems-store';
import { TIMED_STATE, type TimedTransferState } from '../../src/core/storage-locations/transfer/storage-transfer-timed';
import { STORAGE_TRANSFER_DRIVES_PROBLEM_CODE } from '../../src/core/storage-locations/transfer/storage-transfer-timed-drives';
import { StorageTransfer } from '../../src/core/storage-locations/transfer/StorageTransfer';
import { validateTransferSnapshot } from '../../src/core/storage-locations/transfer/storage-transfer-snapshot';
import type { TimedTransferSnapshot, TimedTransferController } from '../../src/core/storage-locations/transfer/storage-transfer-timed-runtime';
import type { DESSnapshotV4 } from '../../src/plugins/des/rv-des-snapshot-v4';
import { appendInstanceSnapshotDrives } from '../../src/plugins/des/des-run-snapshot-drives';

// Contracts: plugins 2/4/9; tier-boundary 5/7; component-model 6/7/8;
// node-identity 1/4/5/13. Restore preserves motion; reset starts a new lifetime.

const home = [100, 20, 30];
function fixture(options: { transfer?: Record<string, unknown>; storage?: Record<string, unknown>;
  headless?: boolean; reverseLift?: boolean; rotatedTravel?: boolean; wrongDirection?: boolean;
  wrongAxis?: boolean; scaled?: boolean; noDrives?: boolean; conflict?: object; groups?: readonly number[] } = {}) {
  const drives: RVDrive[] = [], events = new EventEmitter<ViewerEvents>();
  const f = storageTransferFixture(0, true, options.groups ?? [0], {
    identityFrame: true, rngVersion: 2, headless: options.headless,
    storage: { Aisles: 1, Columns: 2, Levels: 1, FirstColumnOffset: 1000, FirstLevelOffset: 200,
      ColumnPitch: 2000, SideDepth: 500, ...options.storage },
    transfer: { Mode: 'Timed', RetrievalInterval: 0, TravelSpeed: 1000, TravelAcceleration: 500,
      LiftSpeed: 500, LiftAcceleration: 250, ForkTime: 3, ForkLift: 50,
      TravelHome: home[0], LiftHome: home[1], ForkHome: home[2],
      ...(!options.noDrives ? Object.fromEntries(['Travel', 'Lift', 'Fork'].map(field =>
        [`Drive${field}`, { type: 'ComponentReference', componentType: 'Drive', address: `#${field.toLowerCase()}` }])) : {}),
      ...options.transfer },
    beforeStart({ scene, registry, host, nodes, storage }) {
      const rig = new Object3D(); rig.name = 'Rig'; setNodeId(rig, 'rig'); scene.add(rig);
      let parent: Object3D = rig;
      for (const [i, direction] of [DriveDirection.LinearX, DriveDirection.LinearY, DriveDirection.LinearZ].entries()) {
        const node = new Object3D(); node.name = 'Axis'; setNodeId(node, ['travel', 'lift', 'fork'][i]);
        parent.add(node); parent = node;
        if (options.rotatedTravel && i === 0) node.rotation.y = Math.PI / 2;
        node.userData.realvirtual.Drive = { Direction: direction };
        const drive = new RVDrive(node);
        drive.Direction = options.wrongAxis && i === 0 ? DriveDirection.RotationX
          : options.wrongDirection && i === 0 ? DriveDirection.LinearY
            : options.rotatedTravel && i === 0 ? DriveDirection.LinearZ : direction;
        drive.ReverseDirection = options.reverseLift && i === 1 || false;
        drive.initDrive(); drives.push(drive);
        const path = NodeRegistry.computeNodePath(node);
        registry.registerNode(path, node); registry.register('Drive', path, drive);
      }
      registry.registerSubtreeIds(rig);
      if (options.scaled) {
        // Same moved, rotated and nonuniformly scaled frame for rack and machine.
        rig.position.set(4, 2, -3); rig.rotation.y = 0.6; rig.scale.set(2, 1.5, 0.75);
        const rackFrame = new Object3D(); scene.add(rackFrame);
        rackFrame.position.copy(rig.position); rackFrame.quaternion.copy(rig.quaternion); rackFrame.scale.copy(rig.scale);
        rackFrame.add(storage.node);
        nodes[0].transferNode.position.copy(rig.position);
        nodes[0].transferNode.quaternion.copy(rig.quaternion);
      }
      scene.updateMatrixWorld(true);
      Object.assign(host, { drives, desAddresses: registry, on: events.on.bind(events) });
      if (options.conflict) claimAxes([drives[0]], options.conflict);
    },
  });
  return { ...f, drives, events, positions: () => drives.map(d => d.currentPosition),
    timed: () => f.self.prop[TIMED_STATE] as unknown as TimedTransferState };
}
type Fixture = ReturnType<typeof fixture>;
function incoming(f: Fixture): DESMU {
  const mu = f.runner.liveInstances.find(i => i.adapter === f.source)!.self.spawn() as unknown as DESMU;
  expect(f.transfer.acceptMU(mu)).toBe(true); f.drain(); return mu;
}
function advance(f: Fixture, time: number): void {
  expect(f.manager.processAnimated(time - f.manager.currentTime)).toBeLessThan(10000);
  expect(f.manager.currentTime).toBeCloseTo(time, 8);
}
function positions(f: Fixture, expected: readonly number[], time = f.manager.currentTime): void {
  expected.forEach((v, i) => expect(f.drives[i].currentPosition,
    `${['Travel', 'Lift', 'Fork'][i]} axis (index ${i}) at DES t=${time}`).toBeCloseTo(v, 7));
}

function savedController(saved: DESSnapshotV4): TimedTransferSnapshot {
  const part = saved.parts.find(p => (p.state as { prop?: { __storageTransferTimed?: unknown } })?.prop?.__storageTransferTimed);
  if (!part) throw new Error('Missing timed transfer snapshot');
  return (part.state as unknown as { behaviourState: { timed: TimedTransferSnapshot } }).behaviourState.timed;
}

function continuation(f: Fixture, end: number) {
  const trace: Array<{ time: number; timed: unknown; motion: unknown; positions: number[] }> = [];
  const process = StorageTransfer.des!.onProcessComplete!;
  const spy = vi.spyOn(StorageTransfer.des!, 'onProcessComplete').mockImplementation((self, mu, data) => {
    process(self, mu, data);
    const event = data as { timed?: unknown; motion?: unknown } | undefined;
    if (self.root === f.transferNode && event?.timed) trace.push({ time: self.now, timed: event.timed,
      motion: event.motion, positions: f.positions() });
  });
  try {
    // Also compare interpolation while the restored section is still running.
    f.runner.getTweenRegistry().onRender(f.manager.currentTime + 0.1, 'animated');
    const interpolated = f.positions();
    advance(f, end);
    return { trace, interpolated, positions: f.positions(), timed: structuredClone(f.timed()),
      occupancy: structuredClone(f.storage.model.state), processed: f.sink.totalProcessed,
      queue: f.runner.fullSnapshot().eventQueue };
  } finally { spy.mockRestore(); }
}

describe('StorageTransfer Timed optional drives (2475 4.3 / 9.11)', () => {
  it('reaches each section endpoint at its DES event time, including fork in/lift/out', () => {
    const f = fixture(), move = 2 * Math.sqrt(2), end = 6 + 2 * move;
    const expected = [
      [1, home], [2, [100, 70, 30]], [3, [100, 70, 30]],
      [3 + move, [1000, 250, 30]], [4 + move, [1000, 250, -500]],
      [5 + move, [1000, 200, -500]], [6 + move, [1000, 200, 30]], [end, home],
    ] as const;
    incoming(f);
    expect(f.timed().job?.duration).toBeCloseTo(end, 8);
    let previous: readonly number[] = home;
    for (const [at, to] of expected) {
      advance(f, at - 0.01);
      f.runner.getTweenRegistry().onRender(at - 0.01, 'animated');
      f.positions().forEach((value, i) => {
        if (previous[i] === to[i]) expect(value).toBeCloseTo(to[i], 7);
        else {
          expect(value).toBeGreaterThanOrEqual(Math.min(previous[i], to[i]));
          expect(value).toBeLessThanOrEqual(Math.max(previous[i], to[i]));
          expect(Math.abs(value - to[i])).toBeGreaterThan(1e-7);
        }
      });
      // All events at this deadline dispatch before positions are observed.
      advance(f, at); positions(f, to, at);
      previous = to;
      if (at === 3) {
        f.runner.getTweenRegistry().onRender(3 + move / 4, 'animated');
        expect(f.drives[0].currentPosition).toBeCloseTo(100 + 900 * 0.15625, 7);
      }
    }
    expect(f.timed()).toMatchObject({ storeCycles: 1, stored: 1, job: null });
    positions(f, home);
  });

  it('uses both place poses during a double cycle and picks up before travelling home', () => {
    const f = fixture({ transfer: { DoubleCycle: true } });
    incoming(f); advance(f, f.timed().job!.duration);
    f.timed().pendingRetrievals = 1;
    const start = f.manager.currentTime;
    incoming(f);
    const job = f.timed().job!;
    expect(job).toMatchObject({ kind: 'double', storeSlot: 1, retrieveSlot: 0 });
    // Home->store B is 5s; B->retrieve A is 4s; A->home is 2sqrt(2)s.
    advance(f, start + 3 + 5 + 3 + 4);
    positions(f, [1000, 200, 30]);
    advance(f, start + 3 + 5 + 3 + 4 + 1);
    positions(f, [1000, 200, -500]);
    advance(f, start + 3 + 5 + 3 + 4 + 2);
    positions(f, [1000, 250, -500]);
    advance(f, start + job.duration);
    positions(f, home);
    expect(f.timed()).toMatchObject({ doubleCycles: 1, stored: 2, retrieved: 1 });
    expect(f.sink.totalProcessed).toBe(1);
  });

  it('projects physical mm in scaled/rotated nested frames and honors reversed lift direction', () => {
    const f = fixture({ scaled: true, reverseLift: true });
    const mu = incoming(f);
    // Rack scales x/y/z by 2/1.5/.75; Drive positions remain physical mm.
    const travel = 4, startPut = 3 + travel;
    advance(f, startPut); positions(f, [2000, -350, 30]);
    advance(f, startPut + 1); positions(f, [2000, -350, -375]);
    advance(f, startPut + 2); positions(f, [2000, -300, -375]);
    const atFork = f.drives[2].node.getWorldPosition(new Vector3());
    expect(atFork.distanceTo(f.storage.worldOf(0)!)).toBeLessThan(1e-8);
    advance(f, f.timed().job!.start + f.timed().job!.duration);
    expect(f.storage.model.slotOf({ id: mu.id, gen: mu.generation })).toBe(0);
    positions(f, home);
  });

  it('blocks a competing claim and drive command, then reset releases ownership and restores homes', () => {
    const f = fixture(), commands = new CommandRegistry(); ensureSimCommandsRegistered(commands);
    incoming(f); advance(f, 4);
    expect(f.drives.every(d => axisOwner(d) !== null && d.positionOverwrite)).toBe(true);
    const commandViewer = Object.assign(f.host, { scene: f.scene, runtime: { isAttached: true } }) as unknown as RVViewer;
    expect(commands.enabled('drive.jog', { name: '#travel' }, commandViewer)).toMatchObject({ reason: expect.stringContaining('held') });
    expect(() => claimAxes(f.drives, 'competing-command')).toThrow(AxisOwnershipError);
    f.runner.reset(); f.drain();
    positions(f, home);
    expect(f.drives.every(d => axisOwner(d) === null && !d.positionOverwrite)).toBe(true);
    expect(commands.enabled('drive.jog', { name: '#travel' }, commandViewer)).toBe(true);
    expect(() => claimAxes(f.drives, 'competing-command')).not.toThrow();
    releaseAxes('competing-command');
  });

  it.each(['suspend', 'dispose'] as const)('releases axes and listeners on %s', action => {
    const f = fixture(); incoming(f); advance(f, 4);
    f.runner[action]();
    positions(f, home);
    expect(f.drives.every(d => axisOwner(d) === null && !d.positionOverwrite)).toBe(true);
    f.events.emit('simulation-pause-changed', { paused: true, reason: 'user', reasons: ['user'] });
    positions(f, home);
  });

  it('FastForward exit reaches only the running section end and does not rewind on render', () => {
    const f = fixture({ headless: true }); incoming(f); advance(f, 4);
    const end = f.timed().job!.duration;
    f.runner.setSubMode('animated');
    positions(f, [1000, 250, 30]);
    f.runner.getTweenRegistry().onRender(4.1, 'animated');
    positions(f, [1000, 250, 30]);
    advance(f, end); positions(f, home);
    expect(f.timed().storeCycles).toBe(1);
  });

  it('pause finishes a running section while retaining its deadline and holds until resume', () => {
    const f = fixture(); incoming(f); advance(f, 4);
    const duration = f.timed().job!.duration;
    f.events.emit('simulation-pause-changed', { paused: true, reason: 'user', reasons: ['user'] });
    positions(f, [1000, 250, 30]);
    f.runner.getTweenRegistry().onRender(4.1, 'animated'); positions(f, [1000, 250, 30]);
    expect(f.timed()).toMatchObject({ stored: 0, storeCycles: 0 });
    f.events.emit('simulation-pause-changed', { paused: false, reason: 'user', reasons: [] });
    advance(f, duration); positions(f, home);
    expect(f.timed()).toMatchObject({ storeCycles: 1, totalCycleTime: duration });
  });

  it.each(['missing address', 'wrong component', 'rotary axis', 'wrong direction'] as const)('reports %s and completes orders without motion', kind => {
    const f = fixture({ wrongAxis: kind === 'rotary axis', wrongDirection: kind === 'wrong direction',
      transfer: kind === 'missing address' ? { DriveTravel: { address: '#Axis' } }
        : kind === 'wrong component' ? { DriveTravel: { address: '#rack' } } : {} });
    const initial = f.positions();
    expect(getProblems().some(p => p.code === STORAGE_TRANSFER_DRIVES_PROBLEM_CODE)).toBe(true);
    incoming(f); advance(f, f.timed().job!.duration);
    expect(f.timed()).toMatchObject({ storeCycles: 1, stored: 1 });
    positions(f, initial);
    expect(f.drives.every(d => axisOwner(d) === null)).toBe(true);
  });

  it('does not seize another owner and still completes the timed cycle', () => {
    const owner = { id: 'other' }, f = fixture({ conflict: owner });
    incoming(f); advance(f, f.timed().job!.duration);
    expect(axisOwner(f.drives[0])).toBe(owner);
    expect(f.timed().stored).toBe(1); releaseAxes(owner);
  });

  it.each(['setup', 'cycle start'] as const)('retries an ownership conflict at %s and clears its Problem on success', conflictAt => {
    const owner = { id: 'temporary' }, f = fixture(conflictAt === 'setup' ? { conflict: owner } : {});
    if (conflictAt === 'cycle start') claimAxes([f.drives[0]], owner);
    incoming(f);
    expect(getProblems().some(p => p.code === STORAGE_TRANSFER_DRIVES_PROBLEM_CODE)).toBe(true);
    advance(f, f.timed().job!.duration);
    expect(axisOwner(f.drives[0])).toBe(owner);
    releaseAxes(owner);
    incoming(f);
    expect(getProblems().some(p => p.code === STORAGE_TRANSFER_DRIVES_PROBLEM_CODE)).toBe(false);
    expect(f.drives.every(d => axisOwner(d) !== null)).toBe(true);
    const job = f.timed().job!;
    advance(f, job.start + 3 + 5); positions(f, [3000, 250, 30]);
    advance(f, job.start + job.duration); positions(f, home);
    expect(f.timed()).toMatchObject({ storeCycles: 2, stored: 2 });
  });

  it('keeps resolved snapshot drives in configured order before, during and after motion', () => {
    const f = fixture();
    const instance = f.runner.liveInstances.find(i => i.self.root === f.transferNode)!;
    const declared = () => instance.def.des!.snapshotDrives!(instance.self);
    const savedIds = () => (f.runner.fullSnapshot().parts.find(p => p.key === 'des.drives')!.state as unknown as Array<{ id: string }>).map(d => d.id);
    const expected = f.drives.map(d => f.registry.getAddressForNode(d.node)!).sort();
    const initial = declared();
    expect(initial).toEqual(f.drives);
    expect(savedIds()).toEqual(expected);
    incoming(f); advance(f, 4);
    expect(declared()).toBe(initial);
    expect(savedIds()).toEqual(expected);
    advance(f, f.timed().job!.duration);
    expect(declared()).toBe(initial);
    expect(savedIds()).toEqual(expected);
  });

  it('preserves duplicate adapter drives and deduplicates only hook drives against them', () => {
    const f = fixture(), shared = f.drives[0];
    const source = f.runner.liveInstances.find(i => i.adapter === f.source)!;
    const sink = f.runner.liveInstances.find(i => i.adapter === f.sink)!;
    const transfer = f.runner.liveInstances.find(i => i.self.root === f.transferNode)!;
    const sourceDrives = vi.spyOn(source.adapter, 'drives', 'get').mockReturnValue([shared]);
    const sinkDrives = vi.spyOn(sink.adapter, 'drives', 'get').mockReturnValue([shared]);
    try {
      const out: RVDrive[] = [];
      appendInstanceSnapshotDrives(out, source);
      appendInstanceSnapshotDrives(out, sink);
      expect(out).toHaveLength(2);
      expect(out[0]).toBe(shared);
      expect(out[1]).toBe(shared);
      appendInstanceSnapshotDrives(out, transfer);
      expect(out).toEqual([shared, shared, ...f.drives.slice(1)]);
      expect(out.filter(drive => drive === shared)).toHaveLength(2);
    } finally { sourceDrives.mockRestore(); sinkDrives.mockRestore(); }
  });

  it('includes shared foreign drives once when two components declare them', () => {
    const f = fixture({ groups: [0, 1], storage: { Aisles: 2 } });
    for (const node of f.nodes) {
      const instance = f.runner.liveInstances.find(i => i.self.root === node.transferNode)!;
      expect(instance.def.des!.snapshotDrives!(instance.self)).toEqual(f.drives);
      expect(instance.adapter.drives).toEqual([]);
    }
    const saved = f.runner.fullSnapshot();
    const ids = (saved.parts.find(p => p.key === 'des.drives')!.state as unknown as Array<{ id: string }>).map(d => d.id);
    expect(ids).toEqual(f.drives.map(d => f.registry.getAddressForNode(d.node)!).sort());
    expect(() => f.runner.restoreFull(saved)).not.toThrow();
  });

  it.each(['unconfigured', 'invalid', 'external', 'inert'] as const)('returns no snapshot drives for an %s transfer', kind => {
    const f = fixture({ noDrives: kind === 'unconfigured',
      transfer: kind === 'invalid' ? { DriveTravel: { address: '#missing' } }
        : kind === 'external' ? { Mode: 'External' }
          : kind === 'inert' ? { Storage: { address: '#missing' } } : {} });
    expect(f.runner.liveInstances.find(i => i.self.root === f.transferNode)!.def.des!.snapshotDrives!(f.self)).toEqual([]);
  });

  it('includes referenced drives outside the transfer subtree in the runner snapshot through scene registration', () => {
    const f = fixture();
    for (const drive of f.drives) {
      for (let node: Object3D | null = drive.node; node; node = node.parent) {
        expect(node).not.toBe(f.transferNode);
      }
      expect(f.registry.getByPath('Drive', NodeRegistry.computeNodePath(drive.node))).toBe(drive);
    }
    incoming(f); advance(f, 4);
    f.runner.getTweenRegistry().onRender(f.manager.currentTime, 'animated');
    const saved = JSON.parse(f.runner.snapshotJson()) as DESSnapshotV4;
    const savedDrives = saved.parts.find(p => p.key === 'des.drives')!.state as unknown as Array<{ id: string }>;
    expect(savedDrives.map(d => d.id).sort()).toEqual(f.drives.map(d => f.registry.getAddressForNode(d.node)!).sort());
    expect(savedController(saved).motion.active).toBe(true);
  });

  it.each((['after reset', 'in place'] as const).flatMap(target =>
    [4, 8.5, 9.5].map(offset => ({ target, offset }))))(
    'restores mid-section at +$offset s $target with identical double-cycle events and drive positions', ({ target, offset }) => {
    const f = fixture({ transfer: { DoubleCycle: true } });
    incoming(f); advance(f, f.timed().job!.duration);
    f.timed().pendingRetrievals = 1; incoming(f);
    const job = f.timed().job!;
    expect(job.kind).toBe('double');
    advance(f, job.start + offset);
    f.runner.getTweenRegistry().onRender(f.manager.currentTime, 'animated');
    const atCapture = f.positions();
    const saved = JSON.parse(f.runner.snapshotJson()) as DESSnapshotV4;
    expect(savedController(saved).motion.active).toBe(true);
    const savedDrives = saved.parts.find(p => p.key === 'des.drives')!.state as unknown as Array<{ id: string }>;
    expect(savedDrives.map(d => d.id).sort()).toEqual(f.drives.map(d => f.registry.getAddressForNode(d.node)!).sort());
    const uninterrupted = continuation(f, job.start + job.duration);
    if (target === 'after reset') { f.runner.reset(); f.drain(); }
    // In-place restoration also discards a later cycle's active controller handle.
    else incoming(f);
    f.runner.restoreFull(saved);
    positions(f, atCapture);
    expect(f.drives.every(d => axisOwner(d) !== null && d.positionOverwrite)).toBe(true);
    expect(continuation(f, job.start + job.duration)).toEqual(uninterrupted);
    positions(f, home);
    expect(f.drives.every(d => axisOwner(d) === null)).toBe(true);
    expect(f.timed()).toMatchObject({ doubleCycles: 1, stored: 2, retrieved: 1 });
    // The restored scheduler must remain started, including after reset.
    incoming(f); expect(f.timed().job?.kind).toBe('store');
  });

  it('drops an old event id before in-place restore can dispose the controller', () => {
    const f = fixture(); incoming(f); advance(f, 7.3);
    const sentinel = f.self.in(30, 'ProcessComplete', null, { sentinel: true });
    const saved = JSON.parse(f.runner.snapshotJson()) as DESSnapshotV4;
    f.runner.reset(); f.drain(); incoming(f); advance(f, 4);
    const old = f.manager.queuedEventsWithData().find(e =>
      (e.data as { data?: { timed?: string } })?.data?.timed === 'motion')!;
    expect(old).toBeDefined();
    // Deliberately reuse the old live handle for unrelated, valid restored work.
    const unrelated = saved.eventQueue.find(e => e.id === sentinel)!;
    const collision = saved.eventQueue.find(e => e.id === old.id);
    if (collision && collision !== unrelated) {
      collision.id = sentinel;
      const tweens = saved.parts.find(p => p.key === 'des.tweens')!.state as unknown as Array<{ eventId?: number }>;
      for (const tween of tweens) if (tween.eventId === old.id) tween.eventId = sentinel;
    }
    unrelated.id = old.id;
    saved.nextEventId = Math.max(saved.nextEventId, old.id + 1);
    f.runner.restoreFull(saved);
    const cancel = vi.spyOn(f.self, 'cancel');
    try {
      (f.self.local as unknown as { timed: TimedTransferController }).timed.dispose();
      expect(cancel).not.toHaveBeenCalledWith(old.id);
      expect(f.manager.getEventQueueSnapshot().some(e => e.id === old.id && !e.cancelled)).toBe(true);
    } finally { cancel.mockRestore(); }
  });

  it.each(['section', 'index', 'token', 'barrier'] as const)('rejects a corrupt motion %s before replacing live state', corrupt => {
    const f = fixture(); incoming(f); advance(f, 4);
    const saved = JSON.parse(f.runner.snapshotJson()) as DESSnapshotV4;
    const invalid = structuredClone(saved), motion = savedController(invalid).motion;
    if (corrupt === 'section') motion.sections[motion.index].to[0] = Infinity;
    if (corrupt === 'index') motion.index = motion.sections.length;
    if (corrupt === 'token') motion.next++;
    if (corrupt === 'barrier') invalid.eventQueue = invalid.eventQueue.filter(e =>
      (e.data as { data?: { timed?: string } } | undefined)?.data?.timed !== 'motion');
    const atCapture = f.positions();
    const part = invalid.parts.find(p => (p.state as { prop?: { __storageTransferTimed?: unknown } })?.prop?.__storageTransferTimed)!;
    const component = part.state as unknown as { prop: Record<string, unknown>; muIds: number[]; behaviourState: unknown };
    // Exercise the transfer validator itself, including Infinity, which the
    // envelope's JSON guard can reject before behaviour validation is reached.
    expect(() => validateTransferSnapshot(component.behaviourState, {
      componentId: part.key, prop: component.prop, events: invalid.eventQueue, frozen: [],
      hasMU: (id, gen) => f.manager.getMU(id)?.generation === gen,
      ownsMU: (id, gen) => component.muIds.includes(id)
        && (gen === undefined || f.manager.getMU(id)?.generation === gen),
    })).toThrow(/StorageTransfer snapshot: invalid .*motion/);
    expect(() => f.runner.restoreFull(invalid)).toThrow(/motion/i);
    expect(f.runner.fullSnapshot()).toEqual(saved);
    positions(f, atCapture);
  });

  it('supports one optional drive on its own', () => {
    const f = fixture({ transfer: { DriveTravel: null, DriveFork: null } });
    incoming(f); advance(f, 3 + 2 * Math.sqrt(2));
    expect(f.drives[1].currentPosition).toBeCloseTo(250, 8);
    expect(f.drives[0].currentPosition).toBe(0); expect(f.drives[2].currentPosition).toBe(0);
    advance(f, f.timed().job!.duration);
    expect(f.drives[1].currentPosition).toBe(home[1]);
  });

  it('projects onto a locally rotated drive instead of assuming its direction name is the frame axis', () => {
    // Only Travel is configured; its local Z points along world X.
    const f = fixture({ rotatedTravel: true, transfer: { DriveLift: null, DriveFork: null } });
    incoming(f); advance(f, 3 + 2 * Math.sqrt(2));
    expect(f.drives[0].currentPosition).toBeCloseTo(-1000, 8);
    expect(getProblems().some(p => p.code === STORAGE_TRANSFER_DRIVES_PROBLEM_CODE)).toBe(false);
    advance(f, f.timed().job!.duration);
    expect(f.drives[0].currentPosition).toBe(home[0]);
  });

  it('extends the fork to the other side of the aisle', () => {
    const f = fixture({ storage: { Columns: 1, Sides: 'Two' } });
    const reserved = f.storage.model.reserve(0, '#other-order');
    incoming(f);
    expect(f.timed().job?.storeSlot).toBe(1);
    expect(f.storage.model.cancel(reserved as number, '#other-order')).toBeNull();
    advance(f, 4 + 2 * Math.sqrt(2));
    positions(f, [1000, 250, 500]);
    advance(f, f.timed().job!.duration); positions(f, home);
  });

  it('leaves drives untouched with all three optional references empty', () => {
    const f = fixture({ noDrives: true }); incoming(f);
    const initial = f.positions(); advance(f, f.timed().job!.duration);
    positions(f, initial);
    expect(f.drives.every(d => axisOwner(d) === null)).toBe(true);
    expect(getProblems().some(p => p.code === STORAGE_TRANSFER_DRIVES_PROBLEM_CODE)).toBe(false);
  });
});
