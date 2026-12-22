// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-runtime-tools — MCP tools for the RUNNING model: drives, signals,
 * sensors, material flow, LogicStep sequences and the simulation clock.
 *
 * Delegate class of McpBridgePlugin (multi-instance dispatcher — see
 * rv-mcp-tools.ts). Split out of the plugin by plan-713 Phase 1, which was a
 * pure code move: every announced name, description, schema, `readOnly`
 * classification and timeout is unchanged, and `rv-mcp-delegate-split.test.ts`
 * proves it against the baseline frozen before the move.
 *
 * The dividing line against the other delegates: this file answers "what is the
 * machine DOING right now" — live values that change on their own. Structure
 * (`web_node_*`, `web_component_*`) and the planner live in
 * `rv-mcp-scene-tools.ts`; the discrete-event and virtual-PLC subsystems in
 * `rv-mcp-desplc-tools.ts`.
 *
 * The convenience getters below reproduce `RVBehavior`'s — the tools used to be
 * methods ON the plugin and read `this.drives` / `this.signals` and friends.
 *
 * Runtime writes use registry commands through web_execute (plan-2007).
 * The former tool names were removed in 6.7.1; use web_execute / web_query.
 */

import type { SignalValue } from '../../interfaces/base-industrial-interface';
import type { RVViewer } from '../../core/rv-viewer';
import type { RVDrive } from '../../core/engine/rv-drive';
import type { RVSensor } from '../../core/engine/rv-sensor';
import type { RVTransportManager } from '../../core/engine/rv-transport-manager';
import type { RVLogicStep } from '../../core/engine/rv-logic-step';
import type { RVMovingUnit, InstancedMovingUnit, MuHolder } from '../../core/engine/rv-mu';
import { Vector3, type Object3D } from 'three';
import { McpTool, McpParam } from '../../core/engine/rv-mcp-tools';
import type { SignalStore } from '../../core/engine/rv-signal-store';
import { isDynamicAxis } from '../../core/engine/rv-axis-contract';
import { ensureMuCommandsRegistered } from '../mu-interaction-plugin';

import { getViewerMode } from '../../core/hmi/connect-state';
import { physicsDiagnostics } from '../../core/engine/rv-physics-registry';
import { serializeProps } from './rv-mcp-serialize';

/** `mus[]` rows of a `transport.status` answer when no `limit` is given. */
export const TRANSPORT_STATUS_DEFAULT_LIMIT = 100;

const round3 = (v: number): number => +v.toFixed(3);

/**
 * What an MU is doing, from the engine's own fields — first match wins:
 * `physics` (a physics provider owns the pose), `gripped` (held by a grip),
 * `held-<holder>` (held by a connection / zone / user / pusher), `blocked`
 * (jammed behind another MU by the accumulation clamp), `moving` (on a surface
 * that runs), `stopped` (on a surface that stands, or on no surface at all).
 */
function muState(mu: RVMovingUnit | InstancedMovingUnit): string {
  if (mu.owner !== 'transport') return 'physics';
  const heldBy = (mu as { heldBy?: MuHolder | null }).heldBy ?? null;
  if (heldBy !== null) return heldBy === 'grip' ? 'gripped' : `held-${heldBy}`;
  if (mu.blocked) return 'blocked';
  return mu.currentSurface && mu.currentSurface.speed !== 0 ? 'moving' : 'stopped';
}

export class McpRuntimeTools {
  constructor(private readonly getViewer: () => RVViewer | undefined) {
    // The removed alias wrappers registered these before dispatch; command doors need them eagerly.
    ensureMuCommandsRegistered();
  }

  private get viewer(): RVViewer | undefined { return this.getViewer(); }
  private get drives(): RVDrive[] { return this.viewer?.drives ?? []; }
  private get sensors(): RVSensor[] { return this.viewer?.transportManager?.sensors ?? []; }
  private get signals(): SignalStore | null { return this.viewer?.signalStore ?? null; }
  private get transportManager(): RVTransportManager | null {
    return this.viewer?.transportManager ?? null;
  }

  /** Read-only command body; preserves the original JSON value contract. */
  async queryDriveList(): Promise<string> {
    return JSON.stringify(this.drives.map(d => ({
      name: d.name,
      path: this.viewer?.registry?.getPathForNode(d.node) ?? null,
      address: this.viewer?.registry?.getAddressForNode(d.node) ?? null,
      currentPosition: +d.currentPosition.toFixed(3),
      targetPosition: +d.targetPosition.toFixed(3),
      targetSpeed: +d.targetSpeed.toFixed(3),
      isRunning: d.isRunning,
      jogForward: d.jogForward,
      jogBackward: d.jogBackward,
      direction: d.Direction,
      upperLimit: d.UpperLimit,
      lowerLimit: d.LowerLimit,
      acceleration: d.Acceleration,
      // plan-673 Phase 4 — only for a DYNAMIC axis, and that is the point: on a
      // kinematic drive the position IS the setpoint, the following error is
      // structurally zero and three constant fields per drive would be noise in
      // the answer every diagnosis starts with. Where they appear, they are the
      // reason the axis is not where it was told to be. The error is the RAW
      // one; `DynamicAxis.BaseFollowingError` is the declared share to subtract.
      ...(isDynamicAxis(d) ? {
        commandedPosition: Number.isFinite(d.commandedPosition) ? +d.commandedPosition.toFixed(3) : null,
        followingError: +d.followingError.toFixed(4),
        actualTorque: +d.actualTorque.toFixed(3),
        saturated: d.saturated,
      } : {}),
    })));
  }

  @McpTool('List PLC signals with values as {signals:[{name,value,type}], total, truncated}. For direction/forced/live-vs-stale diagnosis use web_signal_status instead.', { readOnly: true })
  async webSignalList(
    @McpParam('filter', 'Name substring, case-insensitive.', 'string', false) filter?: string,
    @McpParam('limit', 'Max signals (default 500).', 'number', false) limit?: number,
  ): Promise<string> {
    // plan-2005 F8: the filter is honoured (it used to be dropped silently) and
    // the answer says how many matched, so a cut list never reads as complete.
    const needle = (filter ?? '').toString().trim().toLowerCase();
    const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 500;
    const signals: Array<{ name: string; value: SignalValue; type: string }> = [];
    let total = 0;
    for (const [name, value] of this.signals?.getAll() ?? []) {
      if (needle && !name.toLowerCase().includes(needle)) continue;
      total++;
      if (signals.length < max) signals.push({ name, value, type: typeof value });
    }
    return JSON.stringify({ signals, total, truncated: total > signals.length });
  }

  @McpTool('List PLC signal values, type, direction, force and activity. Optional address is the controller address, source identifies PLC or FMU. Optional modelComment and plcComment preserve each text. Optional comment prefers model over PLC. label always falls back through FMU description, node name and symbol.', { readOnly: true })
  async webSignalStatus(
    @McpParam('filter', 'Only signals whose name contains this substring (case-insensitive). Empty = all.', 'string', false) filter?: string,
    @McpParam('activeOnly', 'Only signals currently live or supplied (drop stale / no-source).', 'boolean', false) activeOnly?: boolean,
    @McpParam('limit', 'Maximum number of signals returned (default 200).', 'number', false) limit?: number,
  ): Promise<string> {
    const store = this.signals;
    if (!store) return JSON.stringify({ error: 'No signal store available' });
    const all = store.getAll();
    const now = Date.now();
    const mode = getViewerMode();
    const q = (filter ?? '').toLowerCase();
    const max = limit && limit > 0 ? limit : 200;

    const activityCounts: Record<string, number> = {};
    const signals: Array<Record<string, unknown>> = [];
    let matched = 0;

    for (const [name, value] of all) {
      if (q && !name.toLowerCase().includes(q)) continue;
      const activity = store.getActivity(name, now, mode);
      activityCounts[activity] = (activityCounts[activity] ?? 0) + 1;
      if (activeOnly && (activity === 'stale' || activity === 'no-source')) continue;
      matched++;
      if (signals.length >= max) continue;
      const plcType = store.getType(name) ?? '';
      const forced = store.isForced(name);
      const meta = store.getSignalMeta(name);
      const ts = store.getLastUpdateTs(name);
      const modelComment = store.modelMeta(name)?.comment;
      const plcComment = store.plcMeta(name)?.comment;
      signals.push({
        name,
        value,
        plcType,
        direction: plcType.startsWith('PLCOutput') ? 'output'
          : plcType.startsWith('PLCInput') ? 'input' : 'unknown',
        activity,
        ageMs: ts !== undefined ? now - ts : null,
        forced,
        forcedValue: forced ? store.getForcedValue(name) : undefined,
        address: meta?.address,
        comment: meta?.comment,
        source: meta?.source,
        modelComment: modelComment?.trim() ? modelComment : undefined,
        plcComment: plcComment?.trim() ? plcComment : undefined,
        label: store.labelOf(name),
      });
    }

    return JSON.stringify({
      mode,
      total: all.size,
      matched,
      returned: signals.length,
      truncated: matched > signals.length,
      activityCounts,
      signals,
    });
  }

  /** Read-only command body; preserves the original JSON value contract. */
  async querySensorList(): Promise<string> {
    return JSON.stringify(this.sensors.map(s => ({
      name: s.node.name,
      occupied: s.occupied,
      mode: s.mode,
      signalOccupied: s.SensorOccupied,
      signalNotOccupied: s.SensorNotOccupied,
    })));
  }

  /**
   * Read-only command body of `transport.status`.
   *
   * The default answer is COMPACT: the counters plus one small fixed row per MU,
   * source, sink, stopper and zone — what a reader needs to see where the
   * carriers are and whether the line is jammed. `mus[]` is cut at `limit`
   * (default {@link TRANSPORT_STATUS_DEFAULT_LIMIT}) and the rest is reported as
   * `musOmitted`; the counters always cover every MU.
   *
   * `verbose: true` returns the original answer unchanged (every own property of
   * each MU / Source / Sink plus world boxes — tens of kilobytes per carrier); it
   * is cut only when a `limit` is given explicitly.
   */
  async queryTransportStatus(verbose?: boolean, limit?: number): Promise<string> {
    const tm = this.transportManager;
    if (!tm) return JSON.stringify({ error: 'No transport manager' });
    let physicsOwnedCount = 0;
    for (const mu of tm.mus) if (mu.owner !== 'transport') physicsOwnedCount++;
    const hasLimit = typeof limit === 'number' && Number.isFinite(limit) && limit >= 0;
    const max = hasLimit ? Math.floor(limit) : verbose === true ? Infinity : TRANSPORT_STATUS_DEFAULT_LIMIT;
    const listed = tm.mus.length > max ? tm.mus.slice(0, max) : tm.mus;
    const musOmitted = tm.mus.length - listed.length;
    if (verbose !== true) {
      const registry = this.viewer?.registry;
      const pathOf = (node: Object3D): string | null => registry?.getPathForNode?.(node) ?? null;
      const addressOf = (node: Object3D): string | null => registry?.getAddressForNode?.(node) ?? null;
      const pos = new Vector3();
      return JSON.stringify({
        detail: 'compact - pass verbose:true for full objects, limit:<n> for more or fewer mus',
        totalSpawned: tm.totalSpawned,
        totalConsumed: tm.totalConsumed,
        activeMUs: tm.mus.length,
        blockedMuCount: tm.blockedMuCount,
        physicsOwnedCount,
        physicsBodies: physicsDiagnostics.bodies,
        physicsKinematicBodies: physicsDiagnostics.kinematicBodies,
        mus: listed.map(mu => {
          const state = muState(mu);
          const surface = mu.currentSurface;
          mu.getWorldPosition(pos);
          return {
            id: mu.id,
            name: mu.getName(),
            state,
            // Registry path of the surface driving the MU; null = no surface drives it.
            surface: surface ? pathOf(surface.node) ?? surface.node.name : null,
            // World position in metres (the engine keeps no position along a path).
            position: [round3(pos.x), round3(pos.y), round3(pos.z)],
            // Speed the surface carries it at, mm/s; 0 while held, jammed or off a
            // surface, null while physics owns the pose (no kinematic speed exists).
            speed: state === 'physics' ? null : state === 'moving' ? round3(surface!.speed) : 0,
          };
        }),
        ...(musOmitted > 0 ? { musOmitted } : {}),
        sources: tm.sources.map(src => ({
          name: src.node.name,
          path: pathOf(src.node),
          address: addressOf(src.node),
          enabled: src.Enabled,
          created: src.Created,
        })),
        sinks: tm.sinks.map(sink => ({
          name: sink.node.name,
          path: pathOf(sink.node),
          address: addressOf(sink.node),
          enabled: sink.DeleteMus,
        })),
        stoppers: [...tm.stoppers].map(stopper => ({ name: stopper.node.name, enabled: stopper.Enabled })),
        zones: [...tm.zones].map(zone => ({
          name: zone.node.name,
          active: zone.active,
          occupied: zone.occupied,
          held: zone.held.map(mu => mu.getName()),
          effects: { detect: zone.Detect, block: zone.Block, hold: zone.Hold },
        })),
      });
    }
    return JSON.stringify({
      totalSpawned: tm.totalSpawned,
      totalConsumed: tm.totalConsumed,
      activeMUs: tm.mus.length,
      // MUs currently jam-blocked by the accumulation gap clamp (plan-255).
      blockedMuCount: tm.blockedMuCount,
      // MUs currently simulated as free rigid bodies (plan-276 physics zones).
      physicsOwnedCount,
      // Dynamic bodies in the physics provider world (0 when physics is off).
      physicsBodies: physicsDiagnostics.bodies,
      // Moving machine parts registered as kinematic bodies (plan-467 F13) —
      // counted IN ADDITION to physicsBodies. Zero here while parts visibly
      // pass through MUs is the answer, not a missing number.
      physicsKinematicBodies: physicsDiagnostics.kinematicBodies,
      stoppers: [...tm.stoppers].map(stopper => ({
        name: stopper.node.name,
        enabled: stopper.Enabled,
        bounds: { min: stopper.bounds.min.toArray(), max: stopper.bounds.max.toArray() },
      })),
      // plan-521 Zones: activation, Detect result, held MUs and the world box.
      zones: [...tm.zones].map(zone => ({
        name: zone.node.name,
        effects: { detect: zone.Detect, block: zone.Block, hold: zone.Hold },
        activation: zone.Activation,
        active: zone.active,
        occupied: zone.occupied,
        held: zone.held.map(mu => mu.getName()),
        bounds: { min: zone.bounds.min.toArray(), max: zone.bounds.max.toArray() },
      })),
      mus: listed.map(mu => ({
        // plan-567: the engine id web_mu_delete / web_mu_move address.
        id: mu.id,
        name: mu.getName(),
        ...serializeProps(mu, 1),
        bounds: { min: mu.aabb.min.toArray(), max: mu.aabb.max.toArray() },
      })),
      sources: tm.sources.map(src => ({
        name: src.node.name,
        ...serializeProps(src, 1),
      })),
      sinks: tm.sinks.map(sink => ({
        name: sink.node.name,
        ...serializeProps(sink, 1),
      })),
      // Only when an explicit `limit` cut the list — the plain verbose answer has no such key.
      ...(musOmitted > 0 ? { musOmitted } : {}),
    });
  }

  /** Read-only command body; preserves the original JSON value contract. */
  async queryLogicFlow(): Promise<string> {
    const engine = this.viewer?.logicEngine;
    if (!engine) return JSON.stringify({ error: 'No logic engine' });

    const mapStep = (step: RVLogicStep): object => {
      const props = serializeProps(step, 1);
      const base: Record<string, unknown> = {
        name: step.name,
        type: step.constructor.name,
        state: step.state,
        progress: step.progress,
        ...props,
      };
      if ('children' in step) {
        base.children = (step as { children: RVLogicStep[] }).children.map(mapStep);
      }
      return base;
    };

    return JSON.stringify({
      stats: engine.stats,
      roots: engine.roots.map(mapStep),
    });
  }
}
