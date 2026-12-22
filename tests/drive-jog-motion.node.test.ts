// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { RVDriveGear } from '../src/core/engine/rv-drive-gear';
import { RVDriveSpeed } from '../src/core/engine/rv-drive-speed';
import { RVDriveProportionalValve } from '../src/core/engine/rv-drive-proportional-valve';
import { RVDriveProfidriveSpeed } from '../src/core/engine/rv-drive-profidrive-speed';
import { claimAxes, releaseAllAxes, registerAxisOwnershipParticipant } from '../src/core/engine/rv-axis-ownership';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { setAiClicks } from '../src/core/hmi/ai-click-choreography-store';

const cleanup: Array<() => void> = [];
beforeAll(async () => { ensureSimCommandsRegistered(); await commandRegistry.preload(['drive.jog', 'drive.stop']); });
beforeEach(() => { vi.useFakeTimers(); setAiClicks(false); });
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off()); releaseAllAxes(); setDriveSpeedOverride(1);
  commandRegistry.attachViewer(undefined); setAiClicks(true); vi.useRealTimers(); vi.restoreAllMocks();
});

function fixture() {
  const scene = new Scene();
  const node = new Object3D(); node.name = 'Axis';
  // Behaviors resolve their drive from its hierarchy path during init(), as
  // in a loaded scene. A detached node computes "", not the registered "Axis".
  scene.add(node);
  const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationZ;
  drive.TargetSpeed = 30; drive.UseAcceleration = false; drive.initDrive();
  const registry = new NodeRegistry(); registry.registerNode('Axis', node); registry.register('Drive', 'Axis', drive);
  const signalStore = new SignalStore();
  const viewer = { registry, drives: [drive], signalStore, runtime: { isAttached: true, isPaused: false },
    logicRunState: 'active', simulationResetSeq: 0 } as unknown as RVViewer;
  const context = { registry, signalStore } as ComponentContext;
  const args = { name: 'Axis', forward: true };
  const jog = (forward = true, options = {}) => commandRegistry.execute('drive.jog', { ...args, forward }, { viewer, origin: 'ui', ...options });
  const step = () => { drive.update(.02); };
  return { scene, node, drive, registry, viewer, context, args, jog, step };
}

describe('drive.jog confirms physical motion (plan-2459 J1)', () => {
  it.each([true, false])('normal jog moves before success (forward=%s), including the first zero-displacement tick', async forward => {
    const f = fixture(); let settled = false;
    const pending = f.jog(forward).then(result => { settled = true; return result; });
    f.step(); await vi.advanceTimersByTimeAsync(10);
    expect(f.drive.currentPosition).toBe(0); expect(settled).toBe(false);
    f.step(); await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toMatchObject({ ok: true, value: { moving: true, positionBefore: 0 } });
    expect(Math.sign(f.drive.currentPosition)).toBe(forward ? 1 : -1);
  });

  it.each([
    ['owner', (f: ReturnType<typeof fixture>) => claimAxes([f.drive], { name: 'PLC follower' }), /PLC follower/],
    ['overwrite', (f: ReturnType<typeof fixture>) => { f.drive.positionOverwrite = true; }, /positionOverwrite/],
    ['limit', (f: ReturnType<typeof fixture>) => { f.drive.UseLimits = true; f.drive.UpperLimit = 0; }, /upper limit/],
    ['override', () => { setDriveSpeedOverride(0); }, /override is 0/],
    ['speed', (f: ReturnType<typeof fixture>) => { f.drive.targetSpeed = 0; }, /TargetSpeed/],
    ['paused', (f: ReturnType<typeof fixture>) => { Object.assign(f.viewer.runtime, { isPaused: true }); }, /paused/],
    ['detached', (f: ReturnType<typeof fixture>) => { Object.assign(f.viewer.runtime, { isAttached: false }); }, /simulation is not running/],
    ['initializing', (f: ReturnType<typeof fixture>) => { f.drive.initialized = false; }, /not initialized/],
    ['follower', (f: ReturnType<typeof fixture>) => { f.drive.isOwner = false; }, /multiuser follower/],
    ['live', (f: ReturnType<typeof fixture>) => { f.drive.liveControlled = true; }, /Live controller/],
    ['interlock', (f: ReturnType<typeof fixture>) => { f.drive.setMotionBlocked({}, true); }, /interlock/],
    ['logic gated', (f: ReturnType<typeof fixture>) => { Object.assign(f.viewer, { logicRunState: 'gated' }); }, /logic is not active/],
    ['loading', (f: ReturnType<typeof fixture>) => { Object.assign(f.viewer, { sceneLoadGate: { loading: true } }); }, /still loading/],
  ] as const)('%s refuses in enabled with exactly the UI and MCP reason and no side effects', async (_name, block, pattern) => {
    const f = fixture(); block(f);
    const before = [f.drive.currentPosition, f.drive.jogForward, f.drive.jogBackward];
    const enabled = commandRegistry.enabled('drive.jog', f.args, f.viewer);
    expect(enabled).not.toBe(true); if (enabled === true) throw new Error('Expected refusal');
    expect(enabled.reason).toMatch(pattern);
    expect(await f.jog()).toMatchObject({ ok: false, kind: 'disabled', reason: enabled.reason });
    const mcp = JSON.parse(await new McpCommandTools(() => f.viewer).webExecute('drive.jog', JSON.stringify(f.args)));
    expect(mcp).toMatchObject({ ok: false, error: enabled.reason });
    expect([f.drive.currentPosition, f.drive.jogForward, f.drive.jogBackward]).toEqual(before);
  });

  it('permits the opposite direction at either limit and confirms arrival at a limit', async () => {
    const f = fixture(); f.drive.UseLimits = true; f.drive.UpperLimit = .3; f.drive.LowerLimit = 0;
    expect(commandRegistry.enabled('drive.jog', { name: 'Axis', forward: false }, f.viewer)).toEqual({ reason: "Drive 'Axis' is at its lower limit" });
    const up = f.jog(); f.step(); f.step(); await vi.advanceTimersByTimeAsync(10);
    expect(await up).toMatchObject({ ok: true, value: { moving: true, position: .3 } });
    f.drive.stop(); const down = f.jog(false); f.step(); f.step(); await vi.advanceTimersByTimeAsync(10);
    expect(await down).toMatchObject({ ok: true, value: { moving: true, position: 0 } });
  });

  it('refuses active path/parallel-kinematics controllers that participate without claiming', () => {
    const f = fixture(); let active = true;
    cleanup.push(registerAxisOwnershipParticipant({ label: 'DELTA PlatformTarget', drives: [f.drive],
      isActive: () => active, pause() {}, resume() {} }));
    expect(commandRegistry.enabled('drive.jog', f.args, f.viewer)).toEqual({ reason: "Axis 'Axis' is controlled by 'DELTA PlatformTarget'" });
    active = false; expect(commandRegistry.enabled('drive.jog', f.args, f.viewer)).toBe(true);
  });

  it('names an active IK path when refusing jog in UI and MCP, while stop on the same axis stays enabled', async () => {
    const f = fixture();
    cleanup.push(registerAxisOwnershipParticipant({ label: 'IKPath PickAndPlace', drives: [f.drive],
      isActive: () => true, pause() {}, resume() {} }));
    const reason = "Axis 'Axis' is controlled by 'IKPath PickAndPlace'";
    expect(commandRegistry.enabled('drive.jog', f.args, f.viewer)).toEqual({ reason });
    expect(await f.jog()).toMatchObject({ ok: false, kind: 'disabled', reason });
    const mcp = JSON.parse(await new McpCommandTools(() => f.viewer).webExecute('drive.jog', JSON.stringify(f.args)));
    expect(mcp).toMatchObject({ ok: false, error: reason });
    expect(commandRegistry.enabled('drive.stop', { name: 'Axis' }, f.viewer)).toBe(true);
    expect(await commandRegistry.execute('drive.stop', { name: 'Axis' }, { viewer: f.viewer, origin: 'ui' })).toMatchObject({ ok: true });
  });

  it('refuses a position follower before its first update, including disabled and direct input states', () => {
    const f = fixture(), follower = new RVDriveFollowPosition(f.node); follower.init(f.context);
    cleanup.push(() => follower.dispose());
    expect(f.drive.driveBehaviors).toContain(follower);
    expect(f.drive.updateCount).toBe(0);
    expect(commandRegistry.enabled('drive.jog', f.args, f.viewer)).toBe(true);
    follower.commandPosition(12);
    expect(commandRegistry.enabled('drive.jog', f.args, f.viewer)).toEqual({ reason: "Drive_FollowPosition controls 'Axis'" });
    follower.neutralizePosition(); follower.commandEnable(false);
    expect(commandRegistry.enabled('drive.jog', f.args, f.viewer)).toEqual({ reason: "Drive_FollowPosition controls 'Axis' (Enable is false)" });
    follower.commandEnable(true); expect(commandRegistry.enabled('drive.jog', f.args, f.viewer)).toBe(true);
  });

  it('refuses a geared slave while leaving the master available', () => {
    const f = fixture(), masterNode = new Object3D(); masterNode.name = 'Master';
    f.scene.add(masterNode);
    const master = new RVDrive(masterNode); master.TargetSpeed = 30; master.initDrive();
    f.registry.registerNode('Master', masterNode); f.registry.register('Drive', 'Master', master);
    f.viewer.drives.push(master);
    const gear = new RVDriveGear(f.node); gear.MasterDrive = master; gear.init(f.context);
    expect(f.drive.driveBehaviors).toContain(gear);
    expect(f.drive.updateCount).toBe(0);
    expect(commandRegistry.enabled('drive.jog', f.args, f.viewer)).toEqual({ reason: "Drive_Gear controls 'Axis' from 'Master'" });
    expect(commandRegistry.enabled('drive.jog', { name: 'Master', forward: true }, f.viewer)).toBe(true);
  });

  it.each([RVDriveSpeed, RVDriveProportionalValve, RVDriveProfidriveSpeed])('refuses a cyclic controller before it can overwrite manual jog flags (%s)', Controller => {
    const f = fixture(), controller = new Controller(f.node); controller.init(f.context);
    cleanup.push(() => controller.dispose());
    expect(f.drive.driveBehaviors).toContain(controller);
    expect(f.drive.updateCount).toBe(0);
    const enabled = commandRegistry.enabled('drive.jog', f.args, f.viewer);
    expect(enabled).toEqual({ reason: expect.stringMatching(/Drive_.* controls 'Axis'/) });
    expect(f.drive.jogForward).toBe(false);
  });

  it('does not report a scalar change as motion when kinematics restores the node pose', async () => {
    const f = fixture(), position = f.node.position.clone(), rotation = f.node.quaternion.clone();
    const pending = f.jog(); f.step(); f.step();
    f.node.position.copy(position); f.node.quaternion.copy(rotation);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toMatchObject({ ok: false, details: { moving: false }, reason: expect.stringContaining('kinematic constraint') });
  });

  it.each(['virtual', 'belt'])('confirms a %s drive through its physical drive coordinate without moving its frame', async kind => {
    const f = fixture();
    if (kind === 'virtual') { f.drive.Direction = DriveDirection.Virtual; f.drive.initDrive(); }
    else f.drive.isTransportSurface = true;
    const position = f.node.position.clone(), pending = f.jog(); f.step(); f.step();
    await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toMatchObject({ ok: true, value: { moving: true } });
    expect(f.node.position.equals(position)).toBe(true);
  });

  it('returns ok:false and moving:false if a behavior takes the position after enablement', async () => {
    const f = fixture(); f.drive.driveBehaviors.push({ update() { f.drive.positionClaimedThisTick = true; } });
    const pending = f.jog(); f.step(); await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toMatchObject({ ok: false, reason: "A drive behavior controls 'Axis' position", details: { moving: false } });
    expect(f.drive.jogForward).toBe(false);
  });

  it.each([false, true])('times out honestly when the drive never moves (stepped=%s) and disarms the jog', async stepped => {
    const f = fixture(), pending = f.jog();
    if (stepped) { f.step(); f.step(); f.drive.currentPosition = 0; }
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toMatchObject({ ok: false, details: { moving: false },
      reason: expect.stringMatching(stepped ? /kinematic constraint/ : /did not step/) });
    expect(f.drive.jogForward).toBe(false); expect(f.drive.jogBackward).toBe(false);
    f.step(); f.step(); expect(f.drive.currentPosition).toBe(0);
  });

  it('does not mistake a reverse-direction braking step for the requested motion', async () => {
    const f = fixture(); f.drive.currentSpeed = 30;
    const pending = f.jog(false); f.step(); await vi.advanceTimersByTimeAsync(10);
    f.step(); f.step(); await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toMatchObject({ ok: true, value: { moving: true } });
    expect(f.drive.currentPosition).toBeLessThan(0);
  });

  it('an aborted pending jog cannot begin moving later', async () => {
    const f = fixture(), abort = new AbortController(), pending = f.jog(true, { signal: abort.signal });
    abort.abort(); await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toMatchObject({ ok: false, details: { moving: false } });
    expect(f.drive.jogForward).toBe(false);
  });

  it('a superseded jog cannot stop its replacement', async () => {
    const f = fixture(), first = f.jog(), second = f.jog(false);
    f.step(); f.step(); await vi.advanceTimersByTimeAsync(10);
    expect(await first).toMatchObject({ ok: false }); expect(await second).toMatchObject({ ok: true });
    expect(f.drive.jogBackward).toBe(true);
  });
});
