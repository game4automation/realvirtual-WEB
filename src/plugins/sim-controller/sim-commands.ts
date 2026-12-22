// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * sim-commands — the RUNTIME commands (plan-499 Phase 3): simulation clock,
 * master speed, drive jog/stop and PLC signal writes.
 *
 * One definition per action, several views:
 *
 * | Command              | UI view                                   | MCP tool                  |
 * |----------------------|-------------------------------------------|---------------------------|
 * | `sim.playPause`      | Sim toolbar Play/Pause segment, Space     | `web_sim_play_pause`      |
 * | `sim.reset`          | Sim toolbar Reset segment, Shift+R        | `web_sim_reset`           |
 * | `sim.speedOverride`  | Sim toolbar speed menu (segment = anchor) | `web_drive_speed_override`|
 * | `drive.jog`          | Inspector Drive ▸ Jog + / Jog −           | `web_drive_jog`           |
 * | `drive.stop`         | Inspector Drive ▸ Stop                    | `web_drive_stop`          |
 * | `signal.setBool`     | Inspector PLC…Bool ▸ Toggle               | `web_signal_set_bool`     |
 * | `signal.setFloat`    | — (no numeric button primitive)           | `web_signal_set_float`    |
 *
 * Runtime controls stay eager with the core sim controller. The optional text
 * command keeps its descriptor here and loads its implementation on demand.
 * The rules preserve the pre-migration tool reasons for agents and buttons.
 *
 * Signal writes are attributed by ORIGIN: an MCP dispatch writes as the bridge
 * (`mcp-bridge` / `'mcp'`, unchanged from the tool), a click as the HMI.
 */

import type { SignalValue } from '../../interfaces/base-industrial-interface';
import { connectWriteSeatRefusal } from '../../core/hmi/connect-write-seat-refusal';
import { runLeaseBlocker } from '../../core/hmi/rv-run-lease';
import type { Object3D } from 'three';
import { connectionModeLabel } from '../../core/engine/rv-connection-mode';
import { resolveMainConnectionMode } from '../../core/engine/rv-connection-mode-resolve';
import { ArrowBack, ArrowForward, Stop, SwapVert } from '@mui/icons-material';
import type { RVViewer } from '../../core/rv-viewer';
import type { RVDrive } from '../../core/engine/rv-drive';
import { resolveComponentForUser } from '../../core/engine/rv-drive-lookup';
import { axisOwner, axisOwnerLabel, axisParticipantRefusal, axisParticipantJogRefusal } from '../../core/engine/rv-axis-ownership';
import {
  commandRegistry,
  CommandError,
  type CommandArgType,
  type CommandContext,
  type CommandEnabled,
  type CommandDescriptor,
  type CommandImpl,
  type CommandMcpMirror,
  type CommandOrigin,
  type CommandRegistry,
} from '../../core/hmi/rv-command-registry';
import { USER_PAUSE_REASON } from '../../core/engine/rv-constants';
import { FOLLOWER_MODE, FOLLOWER_MODE_REASON } from '../../core/engine/rv-follower-flag';
import { getDriveSpeedOverride, setDriveSpeedOverride } from '../../core/engine/rv-speed-override';
import {
  createSignalWriter,
  type SignalStore,
  type SignalWriter,
  type SignalWriterKind,
} from '../../core/engine/rv-signal-store';
import { isSignalComponentTypeKey, type NodeRegistry } from '../../core/engine/rv-node-registry';
import { getAssetReference, getPlacementMeta } from '../../core/engine/rv-asset-reference';
import { isNestedPlacementRoot } from '../../core/engine/rv-placement-instancer';
import {
  componentActionRegistry,
  type ComponentAction,
  type ComponentActionContext,
} from '../../core/hmi/rv-component-action-registry';

// ─── Args ───────────────────────────────────────────────────────────────

export interface PlayPauseArgs { readonly paused?: boolean | null }
export interface SpeedOverrideArgs { readonly factor?: number | null }
export interface DriveJogArgs { readonly name: string; readonly forward?: boolean | null }
export interface DriveNameArgs { readonly name: string }
export interface SignalSetArgs<V extends SignalValue> {
  readonly name: string;
  readonly value: V;
  /** Fan-out: write the signal named `name` in every placed instance of this asset (plan-757 F12). */
  readonly asset?: string | null;
}

// ─── Reasons (the pre-migration tool texts) ─────────────────────────────

export const NO_SIGNAL_STORE = 'No signal store available';
export const FACTOR_REQUIRED = 'factor is required to change the speed (omit it only to read the current value)';
export const driveNotFound = (name: string): string => `Drive "${name}" not found`;
/**
 * A jog only sets the drive's jog flags — the simulation step moves the axis.
 * In a mode that detaches the runtime (the asset editor while authoring) nothing
 * steps, so the click used to do nothing at all. Say why instead.
 */
export const JOG_NEEDS_RUNTIME =
  'The simulation is not running in this mode — start a test run to jog, or use Drive Test in Quick Edit';
export const signalNotFound = (name: string): string => `Signal "${name}" not found`;

// ─── Button keys (the ONE formula for views and bindings) ───────────────

export const SIM_PLAY_PAUSE_KEY = 'sim.play-pause';
export const SIM_RESET_KEY = 'sim.reset';
export const SIM_SPEED_KEY = 'sim.speed';
export const driveJogKey = (name: string, forward: boolean): string =>
  `drive.jog:${name}:${forward ? 'forward' : 'backward'}`;
export const driveStopKey = (name: string): string => `drive.stop:${name}`;
export const signalSetKey = (name: string): string => `signal.set:${name}`;

// ─── Signal writers (attribution by origin) ─────────────────────────────

/** Writer id of the bridge — unchanged from the tool, so the signal UI still says "mcp". */
const MCP_WRITER_ID = 'mcp-bridge';
const HMI_WRITER_ID = 'inspector-action';

const writers = new WeakMap<SignalStore, Map<SignalWriterKind, SignalWriter>>();

export function writerFor(store: SignalStore, origin: CommandOrigin | undefined): SignalWriter {
  const kind: SignalWriterKind = origin === 'mcp' ? 'mcp' : 'hmi';
  let byKind = writers.get(store);
  if (!byKind) { byKind = new Map(); writers.set(store, byKind); }
  let w = byKind.get(kind);
  if (!w) {
    w = createSignalWriter(store, kind === 'mcp' ? MCP_WRITER_ID : HMI_WRITER_ID, kind);
    byKind.set(kind, w);
  }
  return w;
}

// ─── Fan-out (moved from rv-mcp-runtime-tools, plan-757 F12) ────────────

/** Last path segment without a `.glb`/`.gltf` extension — how a user names a file. */
function fileStem(id: string): string {
  const leaf = id.split(/[\\/]/).pop() ?? id;
  return leaf.replace(/\.(glb|gltf)$/i, '');
}

/**
 * Roots of every live PLACEMENT (non-identity instance) of `asset` (plan-757
 * F12): the reference's `assetId`, the placement's `catalogId`, the bake key,
 * its file stem or the asset's own root name — exact, case-sensitive. NESTED
 * instances (a reference inside a placed asset) are instances and are matched
 * like any other: `asset = <inner>` reaches every nested copy.
 */
export function placementRootsOfAsset(viewer: RVViewer, asset: string): Object3D[] {
  const wanted = asset.trim();
  const wantedStem = fileStem(wanted);
  const out: Object3D[] = [];
  for (const inst of viewer.bakeRegistry?.instances ?? []) {
    if (inst.identity || inst.released) continue;
    const root = inst.root;
    const candidates = [
      getAssetReference(root)?.assetId,
      getPlacementMeta(root)?.catalogId,
      inst.baked.assetId,
      inst.baked.template.name,
    ];
    const hit = candidates.some((c) => c && (c === wanted || fileStem(c) === wantedStem));
    if (hit) out.push(root);
  }
  return out;
}

/**
 * The registry path of the signal node named `name` inside `root`: a node
 * whose `PLC*` extras carry `Name === name`, or (no explicit name) whose node
 * name is `name`. The walk stops at a NESTED placement root: a signal of the
 * inner asset belongs to the inner instance and is addressed through it.
 */
export function signalPathInInstance(root: Object3D, name: string, registry: NodeRegistry, store: SignalStore): string | null {
  let found: string | null = null;
  const visitNode = (node: Object3D): void => {
    const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
    if (!rv) return;
    for (const key in rv) {
      if (!isSignalComponentTypeKey(key)) continue;
      const data = rv[key] as { Name?: unknown } | undefined;
      const authored = typeof data?.Name === 'string' && data.Name.length > 0 ? data.Name : node.name;
      if (authored !== name) continue;
      const path = registry.getPathForNode(node);
      if (path && store.exactNameForPath(path) !== undefined) { found = path; return; }
    }
  };
  const visit = (node: Object3D): void => {
    if (found) return;
    if (node !== root && isNestedPlacementRoot(node)) return;
    visitNode(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return found;
}

export function fanOutSignal(ctx: CommandContext, name: string, value: SignalValue, asset: string): Record<string, unknown> {
  const viewer = ctx.viewer;
  const store = viewer.signalStore;
  const registry = viewer.registry;
  if (!store || !registry) throw new CommandError('No viewer');
  const roots = placementRootsOfAsset(viewer, asset);
  if (roots.length === 0) {
    throw new CommandError(`No placed instance of asset "${asset}" — match by AssetReference.assetId, PlacementMeta.catalogId, the bake key, its file name or the asset root name`);
  }
  const writer = writerFor(store, ctx.origin);
  const written: Array<{ root: string; path: string; previous: SignalValue | undefined }> = [];
  const missing: string[] = [];
  for (const root of roots) {
    const rootPath = registry.getPathForNode(root) ?? root.name;
    const path = signalPathInInstance(root, name, registry, store);
    if (!path) { missing.push(rootPath); continue; }
    const previous = store.getByPath(path);
    writer.setByPath(path, value);
    written.push({ root: rootPath, path, previous });
  }
  if (written.length === 0) {
    throw new CommandError(
      `Signal "${name}" exists in none of the ${roots.length} placed instance(s) of "${asset}"`,
      { instances: missing },
    );
  }
  return { name, value, previous: written[0].previous, asset, instances: roots.length, written, missing };
}

// ─── Implementations ────────────────────────────────────────────────────

const findDrive = (viewer: RVViewer, name: string) => resolveComponentForUser<RVDrive>(viewer, name, 'Drive');

function driveEnabled(viewer: RVViewer, name: string): CommandEnabled {
  if (viewer.followerMode?.active) return { reason: FOLLOWER_MODE_REASON, details: { code: FOLLOWER_MODE } };
  const result = findDrive(viewer, name);
  if (result.kind === 'not-found') return { reason: driveNotFound(String(name ?? '')) };
  if (result.kind === 'ambiguous') return {
    reason: `Drive name '${name}' is ambiguous (${result.candidates.length} matches) - use a path or address from drive.list`,
    details: { code: 'ambiguous-path', candidates: result.candidates },
  };
  const owner = axisOwner(result.component);
  if (owner !== null) {
    const label = axisOwnerLabel(result.component)!;
    return { reason: `Axis '${result.component.name}' is held by ${label === 'ik-target-edit' ? 'IK target editing - deselect the robot to jog' : label}` };
  }
  const reason = axisParticipantRefusal(result.component);
  if (reason) return { reason };
  return true;
}

function resolvedDrive(viewer: RVViewer, name: string): RVDrive {
  const result = findDrive(viewer, name);
  if (result.kind !== 'hit') throw new CommandError(driveNotFound(name));
  return result.component;
}

const present = (v: unknown): boolean => v !== undefined && v !== null;
const simulationEnabled = (ctx: CommandContext): CommandEnabled => ctx.viewer.followerMode?.active
  ? { reason: FOLLOWER_MODE_REASON, details: { code: FOLLOWER_MODE } } : true;

const playPause: CommandImpl<PlayPauseArgs, Record<string, unknown>> = {
  enabled: simulationEnabled,
  run: (ctx, a) => {
    const v = ctx.viewer;
    const userPaused = v.simulationPauseReasons.includes(USER_PAUSE_REASON);
    const toggled = !present(a?.paused);
    const next = toggled ? !userPaused : a.paused === true;
    // DES: Play (or the toggle) after "Run finished" CONTINUES the run - the clock runs on.
    let continued = false;
    if (!(present(a?.paused) && a.paused === true)) {
      const ctl = v.simulationKernel?.desControl?.() ?? null;
      if (ctl?.runComplete && ctl.continueRun) continued = ctl.continueRun();
    }
    if (continued) {
      v.setSimulationPaused(USER_PAUSE_REASON, false);
      return {
        wasPaused: userPaused, toggled, paused: v.isSimulationPaused, userPaused: false,
        reasons: [...v.simulationPauseReasons], continued: true,
      };
    }
    v.setSimulationPaused(USER_PAUSE_REASON, next);
    return {
      wasPaused: userPaused,
      toggled,
      paused: v.isSimulationPaused,
      userPaused: next,
      reasons: [...v.simulationPauseReasons],
    };
  },
};

const reset: CommandImpl<Record<string, never>, Record<string, unknown>> = {
  enabled: simulationEnabled,
  run: (ctx) => {
    const tm = ctx.viewer.transportManager;
    const before = { mus: tm?.mus.length ?? 0, totalSpawned: tm?.totalSpawned ?? 0 };
    ctx.viewer.resetSimulation();
    // DES: Reset never autostarts - the run waits at time 0, paused, until Play (Thomas 2026-10-27).
    if (ctx.viewer.simulationKernel?.desControl?.()) ctx.viewer.setSimulationPaused(USER_PAUSE_REASON, true);
    const tm2 = ctx.viewer.transportManager;
    return { before, after: { mus: tm2?.mus.length ?? 0, totalSpawned: tm2?.totalSpawned ?? 0 } };
  },
};

/** plan-2676 D3: the one speed span of every caller (toolbar, MCP, start layout). */
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 20;
/** plan-2676 T1: in the command result and next to the toolbar selector while a real controller drives the model. */
export const SPEED_LIVE_WARNING = 'A real controller is connected: the speed factor accelerates only the model, not the PLC.';

/** plan-2676 T3: 0 = pause (null), below the span = SPEED_MIN, above = SPEED_MAX. */
export function speedRequest(factor: number): number | null {
  return factor === 0 ? null : Math.min(SPEED_MAX, Math.max(SPEED_MIN, factor));
}

/** plan-2676 T1: a real controller is connected and owns the model (PLC mode, not held in Simulation). */
export function speedLiveControlled(viewer: Pick<RVViewer, 'connectionMode'> | null | undefined): boolean {
  const s = viewer?.connectionMode?.state;
  return !!s && (s.takeover || (s.interfaceConnected && s.mode === 'PLC' && !s.held));
}

const speedOverride: CommandImpl<SpeedOverrideArgs, Record<string, unknown>> = {
  enabled: (_ctx, a) => {
    const enabled = simulationEnabled(_ctx);
    if (enabled !== true) return enabled;
    if (!present(a?.factor)) return { reason: FACTOR_REQUIRED };
    if (typeof a.factor !== 'number' || !Number.isFinite(a.factor)) return { reason: 'factor must be a number' };
    if (a.factor < 0) return { reason: 'factor must be 0 (pause) or greater' };
    return true;
  },
  run: (ctx, a) => {
    const asked = a.factor as number;
    const target = speedRequest(asked);
    // T3: 0 pauses like sim.playPause and keeps the factor.
    if (target === null) {
      ctx.viewer.setSimulationPaused(USER_PAUSE_REASON, true);
      return { factor: getDriveSpeedOverride(), paused: true };
    }
    const factor = setDriveSpeedOverride(target);
    return { factor, ...(factor !== asked ? { requested: asked } : {}),
      ...(factor !== 1 && speedLiveControlled(ctx.viewer) ? { warning: SPEED_LIVE_WARNING } : {}) };
  },
};

const driveJog: CommandImpl<DriveJogArgs, Record<string, unknown>> = {
  enabled: (ctx, a) => {
    const enabled = driveEnabled(ctx.viewer, a?.name);
    if (enabled !== true) return enabled;
    const v = ctx.viewer, d = resolvedDrive(v, a.name);
    const participantReason = axisParticipantJogRefusal(d);
    if (participantReason) return { reason: participantReason };
    if (!v.runtime?.isAttached) return { reason: JOG_NEEDS_RUNTIME };
    if (v.runtime.isPaused || v.isSimulationPaused) return { reason: 'Simulation is paused - resume it before jogging' };
    if (v.logicRunState !== undefined && v.logicRunState !== 'active') return { reason: 'Model logic is not active yet' };
    if (v.sceneLoadGate?.loading || (v.placements && v.placements.state !== 'idle')) return { reason: 'Scene is still loading - wait before jogging' };
    if (!d.initialized) return { reason: `Drive '${d.name}' is not initialized yet` };
    if (!d.isOwner) return { reason: `Drive '${d.name}' is a multiuser follower` };
    if (d.motionBlocked) return { reason: `Drive '${d.name}' is blocked by a motion interlock` };
    if (d.liveControlled) return { reason: `Live controller owns '${d.name}'` };
    if (d.positionOverwrite) return { reason: `Drive '${d.name}' position is externally controlled (positionOverwrite)` };
    for (const behavior of d.driveBehaviors) {
      const reason = behavior.manualJogRefusal?.();
      if (reason) return { reason };
    }
    if (getDriveSpeedOverride() === 0) return { reason: 'Simulation speed override is 0' };
    if (!Number.isFinite(d.targetSpeed) || d.targetSpeed <= 0) return { reason: `Drive '${d.name}' TargetSpeed must be greater than 0` };
    if (!Number.isFinite(d.currentPosition)) return { reason: `Drive '${d.name}' position is not finite` };
    // Wrapping is implemented by the smooth core; the fallback jog clamps.
    const wraps = d.jogWrapsLimits;
    if (d.UseLimits && !wraps && (a.forward !== false ? d.currentPosition >= d.UpperLimit : d.currentPosition <= d.LowerLimit)) {
      return { reason: `Drive '${d.name}' is at its ${a.forward !== false ? 'upper' : 'lower'} limit` };
    }
    return true;
  },
  run: async (ctx, a) => {
    const drive = resolvedDrive(ctx.viewer, a.name);
    const dir = a.forward !== false; // default: forward
    const token = {}, registry = ctx.viewer.registry, reset = ctx.viewer.simulationResetSeq;
    pendingJogs.set(drive, token);
    const positionBefore = drive.currentPosition, updateBefore = drive.updateCount, travelBefore = drive.travelOdometer;
    const nodePosition = drive.node.position.clone(), nodeRotation = drive.node.quaternion.clone();
    drive.jogForward = dir;
    drive.jogBackward = !dir;
    const fail = (reason: string): never => { throw new CommandError(reason, { moving: false, positionBefore, position: drive.currentPosition }); };
    const sameDrive = () => {
      const found = findDrive(ctx.viewer, a.name);
      return ctx.viewer.registry === registry && ctx.viewer.simulationResetSeq === reset
        && found.kind === 'hit' && found.component === drive;
    };
    const current = () => ctx.isCurrent?.() !== false && !ctx.signal?.aborted && sameDrive();
    // Poll outside the fixed-update path, after the complete tick (including
    // kinematics/plugins). The legacy jog integrates the PREVIOUS velocity,
    // so its first tick from rest legitimately has no displacement.
    // This is a wall-time deadline: a throttled background tab may not run a
    // fixed step within 1.5 s, so the jog then fails honestly with
    // "Simulation did not step this drive before the jog timed out".
    const deadline = Date.now() + 1500;
    try {
      while (true) {
        await new Promise<void>(resolve => setTimeout(resolve, 10));
        if (!current()) fail('Jog cancelled: drive, simulation or command changed');
        if (pendingJogs.get(drive) !== token || drive.jogForward !== dir || drive.jogBackward !== !dir) fail('Jog stopped or superseded before motion was confirmed');
        if (drive.updateCount > updateBefore && drive.positionClaimedThisTick) fail(`A drive behavior controls '${drive.name}' position`);
        const delta = drive.currentPosition - positionBefore;
        const travel = drive.jogWrapsLimits ? drive.travelOdometer - travelBefore : delta;
        const poseChanged = drive.Direction === 'Virtual' || drive.isTransportSurface
          || !drive.node.position.equals(nodePosition) || !drive.node.quaternion.equals(nodeRotation);
        const moved = drive.updateCount > updateBefore && poseChanged && Number.isFinite(travel) && (dir ? travel > 0 : travel < 0);
        // Reaching the requested limit is successful motion. Other blockers
        // (especially a new controller) still outrank an observed displacement.
        const gate = driveJog.enabled(ctx, a);
        const atLimit = drive.UseLimits && (dir ? drive.currentPosition >= drive.UpperLimit : drive.currentPosition <= drive.LowerLimit);
        if (gate !== true && !(moved && atLimit && gate.reason === `Drive '${drive.name}' is at its ${dir ? 'upper' : 'lower'} limit`)) fail(gate.reason);
        if (moved) {
          return { name: a.name, jogForward: dir, jogBackward: !dir, moving: true, positionBefore, position: drive.currentPosition };
        }
        if (Date.now() >= deadline) fail(drive.updateCount === updateBefore
          ? 'Simulation did not step this drive before the jog timed out'
          : `Drive '${drive.name}' did not move in the requested direction - a behavior or kinematic constraint may be overriding it`);
      }
    } catch (error) {
      // Never leave an unconfirmed jog armed to start later, and never stop a
      // replacement command, a reset pose or another controller's axis.
      if (pendingJogs.get(drive) === token && sameDrive() && axisOwner(drive) === null
          && drive.jogForward === dir && drive.jogBackward === !dir) {
        drive.jogForward = false;
        drive.jogBackward = false;
        if (!drive.positionOverwrite && !drive.liveControlled
            && !drive.driveBehaviors.some(behavior => behavior.manualJogRefusal?.())) drive.stop();
      }
      throw error;
    } finally {
      if (pendingJogs.get(drive) === token) pendingJogs.delete(drive);
    }
  },
};

const pendingJogs = new WeakMap<RVDrive, object>();

const driveStop: CommandImpl<DriveNameArgs, Record<string, unknown>> = {
  enabled: (ctx, a) => driveEnabled(ctx.viewer, a?.name),
  run: (ctx, a) => {
    const drive = resolvedDrive(ctx.viewer, a.name);
    pendingJogs.delete(drive);
    drive.jogForward = false;
    drive.jogBackward = false;
    drive.stop();
    return { name: a.name, stopped: true };
  },
};

function signalSet<V extends SignalValue>(): CommandImpl<SignalSetArgs<V>, Record<string, unknown>> {
  return {
    enabled: (ctx, a) => {
      const enabled = simulationEnabled(ctx);
      if (enabled !== true) return enabled;
      const store = ctx.viewer.signalStore;
      if (!store) return { reason: NO_SIGNAL_STORE };
      // A fan-out resolves its instances while it writes (reasons with details).
      if (a?.asset) return true;
      return store.get(a?.name) === undefined ? { reason: signalNotFound(String(a?.name ?? '')) } : true;
    },
    run: (ctx, a) => {
      if (a.asset) return fanOutSignal(ctx, a.name, a.value, a.asset);
      const store = ctx.viewer.signalStore as SignalStore;
      const previous = store.get(a.name);
      writerFor(store, ctx.origin).set(a.name, a.value);
      return { name: a.name, value: a.value, previous };
    },
  };
}

// ─── Descriptors ────────────────────────────────────────────────────────

type P = CommandMcpMirror['params'][number];
const req = (name: string, type = 'string'): P => ({ name, type, required: true });
const opt = (name: string, type = 'string'): P => ({ name, type, required: false });

interface Spec {
  readonly id: string;
  readonly label: string | ((args: never) => string);
  readonly argsSchema: Readonly<Record<string, CommandArgType>>;
  readonly buttonKey: (args: never) => string;
  readonly shortcut?: string;
  readonly mcp?: CommandMcpMirror;
  readonly impl: CommandImpl<never, unknown>;
}

const SPECS: readonly Spec[] = [
  {
    id: 'sim.playPause',
    label: (a: PlayPauseArgs) => (a?.paused === true ? 'Pause' : a?.paused === false ? 'Play' : 'Play/Pause'),
    argsSchema: { paused: 'boolean' }, shortcut: 'Space',
    buttonKey: () => SIM_PLAY_PAUSE_KEY,
    mcp: { tool: 'web_sim_play_pause', params: [opt('paused', 'boolean')] },
    impl: playPause as CommandImpl<never, unknown>,
  },
  {
    id: 'sim.reset', label: 'Reset simulation', argsSchema: {}, shortcut: 'Shift+R',
    buttonKey: () => SIM_RESET_KEY,
    mcp: { tool: 'web_sim_reset', params: [] },
    impl: reset as CommandImpl<never, unknown>,
  },
  {
    id: 'sim.speedOverride',
    label: (a: SpeedOverrideArgs) => (present(a?.factor) ? `Speed ${a.factor}×` : 'Speed override'),
    argsSchema: { factor: 'number' },
    buttonKey: () => SIM_SPEED_KEY,
    mcp: { tool: 'web_drive_speed_override', params: [opt('factor', 'number')] },
    impl: speedOverride as CommandImpl<never, unknown>,
  },
  {
    id: 'drive.jog',
    label: (a: DriveJogArgs) => (a?.forward === false ? 'Jog backward' : 'Jog forward'),
    argsSchema: { name: 'string', forward: 'boolean' },
    buttonKey: (a: DriveJogArgs) => driveJogKey(String(a?.name ?? ''), a?.forward !== false),
    mcp: { tool: 'web_drive_jog', params: [req('name'), opt('forward', 'boolean')] },
    impl: driveJog as CommandImpl<never, unknown>,
  },
  {
    id: 'drive.stop', label: 'Stop drive', argsSchema: { name: 'string' },
    buttonKey: (a: DriveNameArgs) => driveStopKey(String(a?.name ?? '')),
    mcp: { tool: 'web_drive_stop', params: [req('name')] },
    impl: driveStop as CommandImpl<never, unknown>,
  },
  {
    id: 'signal.setBool', label: 'Set signal', argsSchema: { name: 'string', value: 'boolean', asset: 'string' },
    buttonKey: (a: SignalSetArgs<boolean>) => signalSetKey(String(a?.name ?? '')),
    mcp: { tool: 'web_signal_set_bool', params: [req('name'), req('value', 'boolean'), opt('asset')] },
    impl: signalSet<boolean>() as CommandImpl<never, unknown>,
  },
  {
    id: 'signal.setFloat', label: 'Set signal', argsSchema: { name: 'string', value: 'number', asset: 'string' },
    buttonKey: (a: SignalSetArgs<number>) => signalSetKey(String(a?.name ?? '')),
    mcp: { tool: 'web_signal_set_float', params: [req('name'), req('value', 'number'), opt('asset')] },
    impl: signalSet<number>() as CommandImpl<never, unknown>,
  },
];

/** Every runtime command id (preload, tests). */
export const SIM_COMMAND_IDS: readonly string[] = [...SPECS.map((s) => s.id), 'signal.setText', 'sim.setConnectionMode', 'sim.connectionMode', 'sim.clock.get', 'sim.clockStatus', 'sim.renderBenchmark', 'sim.backgroundSimulation.set', 'sim.rendering.set'];

/** Build the runtime descriptors (testable seam: no registry side effect). */
export function createSimCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  const runtime = { scope: 'none', available: true, unavailableReason: '', macro: false } as const;
  return [
    { id: 'signal.setText', label: 'Set text signal', readOnly: false, ...runtime,
      unavailableReason: 'Not available',
      argsSchema: { name: 'string', value: 'string', asset: 'string' },
      buttonKey: (a: SignalSetArgs<string>) => signalSetKey(String(a?.name ?? '')),
      impl: () => import('./signal-set-text-impl').then(m => writeSeatGuarded(m.signalSetText as CommandImpl<never, unknown>)) },
    { id: 'sim.clockStatus', label: 'Simulation clock status', readOnly: true, ...runtime, argsSchema: {},
      impl: () => import('../../core/engine/rv-sim-realtime').then(m => m.simClockStatusImpl) },
    { id: 'sim.renderBenchmark', label: 'Measure main render pass', readOnly: true, ...runtime,
      argsSchema: { durationS: 'number' }, cancellable: true,
      impl: () => import('./render-benchmark-impl').then(m => m.renderBenchmarkImpl as CommandImpl<never, unknown>) },
    // Viewer preference: no document transaction / undo step and no macro line (commands-mcp 3, 6).
    { id: 'sim.backgroundSimulation.set', label: 'Keep simulating in background', readOnly: false,
      ...runtime, argsSchema: { enabled: 'boolean' },
      impl: () => import('./sim-settings-commands').then(m => m.backgroundSimulation) },
    { id: 'sim.rendering.set', label: 'Set rendering mode', readOnly: false,
      ...runtime, argsSchema: { mode: 'string' },
      impl: () => import('./sim-settings-commands').then(m => m.rendering) },
    {
      id: 'drive.list', label: 'drive.list', readOnly: true, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: {},
      impl: async () => {
        const { McpRuntimeTools } = await import('../mcp-bridge/rv-mcp-runtime-tools');
        const impl: CommandImpl<{}, unknown> = {
          enabled: () => true,
          run: async (ctx) => JSON.parse(await new McpRuntimeTools(() => ctx.viewer).queryDriveList()),
        };
        return impl;
      },
    } as CommandDescriptor<never, unknown>,
    ...SPECS.map((s): CommandDescriptor<never, unknown> => ({
    id: s.id,
    label: s.label,
    readOnly: false,
    ...(s.shortcut ? { shortcut: s.shortcut } : {}),
    ...runtime,
    unavailableReason: 'Not available',
    buttonKey: s.buttonKey,
    ...(s.mcp ? { mcp: s.mcp } : {}),
    argsSchema: s.argsSchema,
    eagerImpl: s.id.startsWith('sim.') ? guardedSimImpl(s.impl) : writeSeatGuarded(s.impl),
    impl: () => Promise.resolve(s.id.startsWith('sim.') ? guardedSimImpl(s.impl) : writeSeatGuarded(s.impl)),
  })), ...CONNECTION_MODE_SPECS.map((s): CommandDescriptor<never, unknown> => ({
    id: s.id, label: s.label, readOnly: s.readOnly, scope: 'none', available: true,
    unavailableReason: 'Not available', argsSchema: s.argsSchema,
    // Switching Simulation / PLC decides who drives the plant: unlike play / pause / reset it
    // needs the CONNECT write seat, like every operator write (a read-only tab only watches).
    eagerImpl: s.readOnly ? s.impl : writeSeatGuarded(s.impl),
    impl: () => Promise.resolve(s.readOnly ? s.impl : writeSeatGuarded(s.impl)),
  })), { id: 'sim.clock.get', label: 'Simulation clock', readOnly: true, scope: 'none', available: true, // plan-2237
    unavailableReason: '', argsSchema: {}, impl: () => import('./sim-clock-get').then((m) => m.simClockGetImpl) }];
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent eager registration of the runtime commands. */
export function ensureSimCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createSimCommandDescriptors()) registry.register(d);
}

// ─── Inspector actions (ComponentAction.command) ────────────────────────

/** The runtime drive a Drive section belongs to (its node), or null. */
function driveOfNode(ctx: ComponentActionContext): RVDrive | null {
  return (ctx.viewer.drives ?? []).find((d) => d.node === ctx.node) ?? null;
}

/** The SignalStore name of a signal section's node, or null. */
function signalNameOfNode(ctx: ComponentActionContext): string | null {
  const store = ctx.viewer.signalStore;
  if (!store) return null;
  return store.exactNameForPath(ctx.nodePath) ?? store.nameForPath(ctx.nodePath) ?? null;
}

/**
 * A component action that is a VIEW of a command: the section renders it
 * through `useCommandView` (label from the action, reason/afterglow from the
 * command); `onClick` exists for programmatic callers and dispatches the SAME
 * command, so a click is exactly one `execute` either way.
 */
function commandAction(
  spec: Omit<ComponentAction, 'onClick' | 'command'>,
  id: string,
  args: (ctx: ComponentActionContext) => unknown,
): ComponentAction {
  return {
    ...spec,
    command: { id, args },
    onClick: (ctx) => {
      void commandRegistry.execute(id, args(ctx), { origin: 'ui', viewer: ctx.viewer });
    },
  };
}

let actionsRegistered = false;

/** Register the Drive Jog/Stop and signal Toggle inspector actions (idempotent). */
export function registerRuntimeInspectorActions(): void {
  if (actionsRegistered) return;
  actionsRegistered = true;
  const driveName = (ctx: ComponentActionContext): string => ctx.viewer.registry?.getPathForNode(ctx.node) ?? ctx.nodePath;
  const hasDrive = (ctx: ComponentActionContext): boolean => driveOfNode(ctx) !== null;
  componentActionRegistry.register('Drive', [
    commandAction(
      { id: 'jog-backward', label: 'Jog −', icon: ArrowBack, tooltip: 'Jog the drive backward', order: 10, visible: hasDrive,
        group: 'jog', isActive: (ctx) => driveOfNode(ctx)?.jogBackward === true },
      'drive.jog', (ctx) => ({ name: driveName(ctx), forward: false }),
    ),
    // Stop sits BETWEEN the two jog directions — one segmented control, like a jog pendant.
    commandAction(
      { id: 'stop', label: 'Stop', icon: Stop, tooltip: 'Stop the drive (clears jog)', order: 11, visible: hasDrive, group: 'jog' },
      'drive.stop', (ctx) => ({ name: driveName(ctx) }),
    ),
    commandAction(
      { id: 'jog-forward', label: 'Jog +', icon: ArrowForward, tooltip: 'Jog the drive forward', order: 12, visible: hasDrive,
        group: 'jog', isActive: (ctx) => driveOfNode(ctx)?.jogForward === true },
      'drive.jog', (ctx) => ({ name: driveName(ctx), forward: true }),
    ),
  ]);
  const boolToggle = commandAction(
    {
      id: 'toggle', label: (ctx) => (ctx.viewer.signalStore?.get(signalNameOfNode(ctx) ?? '') === true ? 'Set FALSE' : 'Set TRUE'),
      icon: SwapVert, tooltip: 'Write the opposite value into the signal', order: 10,
      visible: (ctx) => signalNameOfNode(ctx) !== null,
      isActive: (ctx) => ctx.viewer.signalStore?.get(signalNameOfNode(ctx) ?? '') === true,
    },
    'signal.setBool',
    (ctx) => {
      const name = signalNameOfNode(ctx) ?? ctx.node.name;
      return { name, value: ctx.viewer.signalStore?.get(name) !== true, asset: null };
    },
  );
  componentActionRegistry.register('PLCOutputBool', [boolToggle]);
  componentActionRegistry.register('PLCInputBool', [boolToggle]);
}

export const simSetConnectionMode: CommandImpl<{ mode?: string }> = {
  enabled: ({ viewer }) => viewer?.connectionMode ? true : { reason: 'No viewer' },
  run: async ({ viewer }, { mode }) => {
    const controller = viewer?.connectionMode;
    if (!controller) return { error: 'No viewer' };
    if (mode === undefined || mode === null || mode === '') {
      const s = controller.state;
      return { ...s, label: connectionModeLabel(s) };
    }
    const wanted = String(mode).trim().toLowerCase();
    if (wanted !== 'simulation' && wanted !== 'plc') {
      return { error: `Unknown mode "${mode}" — use Simulation or PLC` };
    }
    const r = controller.setMode(wanted === 'plc' ? 'PLC' : 'Simulation', resolveMainConnectionMode(viewer!));
    if ('error' in r) return { ...r, ...controller.state };
    return { ...r, label: connectionModeLabel(r) };
  },
};

export const simConnectionMode: CommandImpl = {
  enabled: ({ viewer }) => viewer?.connectionMode ? true : { reason: 'No viewer' },
  run: ({ viewer }) => {
    const controller = viewer?.connectionMode;
    if (!controller) return { error: 'No viewer' };
    const s = controller.state;
    return { ...s, label: connectionModeLabel(s) };
  },
};

const CONNECTION_MODE_SPECS = [
  { id: 'sim.setConnectionMode', label: 'Set connection mode', readOnly: false, argsSchema: { mode: 'string' } as Readonly<Record<string, CommandArgType>>, impl: simSetConnectionMode as CommandImpl<never, unknown> },
  { id: 'sim.connectionMode', label: 'Connection mode', readOnly: true, argsSchema: {} as Readonly<Record<string, CommandArgType>>, impl: simConnectionMode as CommandImpl<never, unknown> },
];

/** Apply the lease check before argument validation for every simulation mutation. */
function guardedSimImpl(impl: CommandImpl<never, unknown>): CommandImpl<never, unknown> {
  return { ...impl, enabled: (ctx, args) => runLeaseBlocker() ?? impl.enabled(ctx, args) };
}

/** Lease first, then CONNECT ownership, then the command's existing argument rule. */
function writeSeatGuarded(impl: CommandImpl<never, unknown>): CommandImpl<never, unknown> {
  return { ...impl, enabled: (ctx, args) => {
    const blocker = runLeaseBlocker();
    if (blocker) return blocker;
    const reason = connectWriteSeatRefusal();
    return reason ? { reason } : impl.enabled(ctx, args);
  } };
}
