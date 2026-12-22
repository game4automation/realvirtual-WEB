// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-ik-target.ts — TypeScript pendant of IKTarget.cs (realvirtual Robotics Pro).
 *
 * A waypoint in a robot IK path. Carries the same authoring properties as the
 * C# IKTarget plus the pre-computed joint angles (`AxisPos`) that the WebViewer
 * replays. Pure config + lifecycle helpers — RVIKPath owns the per-frame tick.
 *
 * Property parity: schema keys = GLB extras keys = C# field names (PascalCase).
 *
 * Replay model: `AxisPos[6]` is the per-axis solution serialized from Unity. The
 * path drives each robot axis drive to AxisPos[i]. Targets that were never solved
 * in Unity (AxisPos all zero / absent) are flagged not-replayable.
 *
 * Interactive re-solving (moving a target → recompute AxisPos) needs the WASM
 * solver (plan-212) and is out of scope for the replay MVP.
 */

import type { Object3D } from 'three';
import type { ComponentSchema, ComponentContext, RVComponent } from './rv-component-registry';
import { registerComponent, loadSchemaFromSpec } from './rv-component-registry';
import { isReleased } from '../rv-release-gate';
import type { NodeRegistry, ComponentRef } from './rv-node-registry';
import { isComponentReference } from './rv-node-path-rewrite.mjs';
import { recordResolvedReference } from './rv-resolved-reference-holders';
import {
  createSignalWriter,
  type SignalStore,
  type SignalWriter,
} from './rv-signal-store';
import type { RVGrip } from './rv-grip';
import { debug, isDebugEnabled } from './rv-debug';
import type { RVToolSeat } from './rv-tool-seat';
import { storedReadOptions } from './rv-carried-root-keys';
import { clearRobotReferenceProblems, resolveComp, storedRobotNode } from './rv-ik-path-target';
import { storedReferenceValue } from './rv-node-path-rewrite.mjs';

export type IKInterpolation = 'PointToPoint' | 'PointToPointUnsynced' | 'Linear';

export class RVIKTarget implements RVComponent {
  // Loaded from the rv-ODT specification (schema/v1/rv-odt.json, plan-187).
  // Replay positions and grip references are schema-declared; lifecycle hooks
  // still read the authored extras to preserve the grip fallback and replay array.
  static readonly schema: ComponentSchema = loadSchemaFromSpec('IKTarget');

  readonly node: Object3D;
  isOwner = true;

  // ── Authoring properties (parity with IKTarget.cs) ──
  FollowInEditMode = true;
  SpeedToTarget = 1;
  LinearAcceleration = 100;
  ExternalAxisMode: 'Fixed' | 'Auto' = 'Fixed';
  ExternalAxisPos = 0;
  InterpolationToTarget: IKInterpolation = 'PointToPoint';
  LinearSpeedToTarget = 500;
  TurnCorrection = false;
  SetSignalDuration = 0.5;
  WaitForSeconds = 0;
  PickAndPlace = false;
  Pick = false;
  Place = false;
  EnableBlending = false;
  BlendRadius = 25;
  ToolChange: 'None' | 'Release' | 'Take' = 'None';
  ToolSeat: RVToolSeat | null = null;
  ExpectedTool: { node: Object3D } | Object3D | null = null;

  // After resolveComponentRefs these hold resolved signal address strings (or null).
  SetSignal: string | null = null;
  WaitForSignal: string | null = null;

  /** Pre-computed joint angles per axis (deg for rotary, mm for linear). Read
   *  from raw node extras in init() — see the note there. */
  AxisPos: number[] = [];

  // ── Resolved in init() ──
  setSignalAddr: string | null = null;
  waitForSignalAddr: string | null = null;
  gripTarget: RVGrip | null = null;
  private _store: SignalStore | null = null;
  private _registry: NodeRegistry | null = null;
  private _writer: SignalWriter | null = null;

  constructor(node: Object3D) {
    this.node = node;
  }

  init(context: ComponentContext): void {
    this._registry = context.registry;
    this._store = context.signalStore;
    this._writer = createSignalWriter(
      context.signalStore,
      `component:IKTarget:${this.node.name}`,
      'component',
    );
    // SetSignal / WaitForSignal are address strings after resolveComponentRefs.
    this.setSignalAddr = typeof this.SetSignal === 'string' ? this.SetSignal : null;
    this.waitForSignalAddr = typeof this.WaitForSignal === 'string' ? this.WaitForSignal : null;

    // Read the replay tuple and fallback references from untouched authored extras.
    const raw = (this.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['IKTarget'];
    if (raw) {
      if (Array.isArray(raw['AxisPos'])) this.AxisPos = (raw['AxisPos'] as unknown[]).map((v) => Number(v));
    }
    this._appliedAxisPos = this.AxisPos;
    this.refreshGrip(context.registry);
  }

  /** Restore raw-derived values after schema/ref application, including undo/redo. */
  reapplyConfig(): void {
    const raw = this.node.userData?.realvirtual?.IKTarget;
    const next = Array.isArray(raw?.AxisPos) ? raw.AxisPos.map((v: unknown) => Number(v)) : [];
    // plan-2516 R7: taught -> not taught keeps the last taught angles as a seed only.
    // plan-2520 Phase 4: AxisPos is a schema property, so schema application has
    // already overwritten this.AxisPos — compare with the last APPLIED value.
    const applied = this._appliedAxisPos.length > 0 ? this._appliedAxisPos : this.AxisPos;
    this.lastTaughtAxisPos = next.length > 0 ? null : applied.length > 0 ? [...applied] : this.lastTaughtAxisPos;
    this.AxisPos = next;
    this._appliedAxisPos = next;
    if (raw?.SetSignal == null) this.SetSignal = null;
    if (raw?.WaitForSignal == null) this.WaitForSignal = null;
    this.setSignalAddr = typeof this.SetSignal === 'string' ? this.SetSignal : null;
    this.waitForSignalAddr = typeof this.WaitForSignal === 'string' ? this.WaitForSignal : null;
    if (this._registry) this.refreshGrip(this._registry);
  }

  /** plan-2516 R7 — last taught angles while "not taught"; volatile, a solve seed only. */
  lastTaughtAxisPos: number[] | null = null;
  private _appliedAxisPos: number[] = [];

  /** Re-read raw references after an edit or undo; schema application cannot restore them. */
  refreshGrip(registry: NodeRegistry): void {
    clearRobotReferenceProblems(registry, this.node, 'IKTarget', 'gripTarget');
    const raw = this.node.userData?.realvirtual?.IKTarget ?? {};
    this.gripTarget = isRef(raw.gripTarget)
      ? resolveComp<RVGrip>(registry, 'Grip', raw.gripTarget, this.node, 'IKTarget', 'gripTarget') : null;
    recordResolvedReference(this, registry, this.node, 'IKTarget', { gripTarget: this.gripTarget }, true);
  }

  /** Resolve the optional socket assertion in the document that authored it. */
  expectedToolNode(): Object3D | null {
    if (this._registry) clearRobotReferenceProblems(this._registry, this.node, 'IKTarget', 'ExpectedTool');
    const raw = this.node.userData?.realvirtual?.IKTarget?.ExpectedTool;
    const stored = storedReferenceValue(raw);
    if (stored && this._registry) {
      const options = storedReadOptions(this.node, 'IKTarget', 'ExpectedTool', raw);
      return storedRobotNode(this._registry, this.node, 'IKTarget', 'ExpectedTool', stored, options);
    }
    const value = this.ExpectedTool;
    return value && 'node' in value ? value.node : value;
  }

  /** True when this target has usable replay angles (was solved in Unity). */
  hasReplayAngles(axisCount: number): boolean {
    return axisCount > 0 && this.AxisPos.length === axisCount && this.AxisPos.every(Number.isFinite);
  }

  /** Raise SetSignal on arrival; a planned tool change suppresses pick/place. */
  onAtTarget(allowPickAndPlace = true): void {
    if (this.setSignalAddr && this._writer) {
      this._writer.setByPath(this.setSignalAddr, true);
    }
    if (allowPickAndPlace && this.PickAndPlace && this.gripTarget) {
      if (this.Pick) this.gripTarget.pick();
      if (this.Place) this.gripTarget.place();
    }
    if (isDebugEnabled('logic')) debug('logic', `IKTarget "${this.node.name}": atTarget (pick=${this.Pick} place=${this.Place})`);
  }
}

function isRef(v: unknown): v is ComponentRef {
  // plan-769 Phase 3: THE guard — every stored form (path, address, kept path).
  return isComponentReference(v);
}

registerComponent({
  type: 'IKTarget',
  schema: RVIKTarget.schema,
  capabilities: { pick: 'select', ui: { badge: '#ce93d8', filter: 'IK Targets', category: 'robotics' },
    // plan-2516: a moved point stores its re-solved angles in the same step.
    transformCommit: isReleased('robot.pointGizmo')
      ? { loadingReason: 'Robot tools are loading', feature: 'robot-quick-program' } : undefined },
  create: (node: Object3D) => new RVIKTarget(node),
});

// plan-2461: the ToolChange write rule (no Pick/Place/PickAndPlace at a tool change point) is
// registered lazily by registerToolChangeWriteRules (hmi/rv-robot-tool-socket-rule.ts), from
// command admission and the robot-tool-change feature, so startup does not reach the composer.
