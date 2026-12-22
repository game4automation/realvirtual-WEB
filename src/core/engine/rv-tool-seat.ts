// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { loadSchemaFromSpec, registerComponent, type ComponentContext, type RVComponent } from './rv-component-registry';
import type { RVRobotIK } from './rv-robot-ik';
import { requestToolChange, type ToolChangeResult } from './rv-robot-tool-change-port';
import { createSignalWriter, type SignalWriter } from './rv-signal-store';
import { wireBoolSignal } from './rv-signal-wiring';
import { slotDeclare, slotUndeclare, slotWrite } from './rv-slot-io';
import { clearProblem, reportProblem } from '../hmi/problems-store';

/** Configuration and standard signal slots; the optional feature drives tick(). */
export class RVToolSeat implements RVComponent {
  static readonly schema = loadSchemaFromSpec('ToolSeat');
  isOwner = true;
  Robot: RVRobotIK | null = null;
  SignalRelease: string | null = null;
  SignalTake: string | null = null;
  SignalOccupied: string | null = null;
  ToleranceMm = 5;
  private context: ComponentContext | null = null;
  private writer: SignalWriter | null = null;
  private offs: (() => void)[] = [];
  private releaseLevel = false;
  private takeLevel = false;
  private releaseBefore = false;
  private takeBefore = false;
  private refusalId: string | null = null;
  private publishedOccupied: boolean | undefined;
  constructor(readonly node: Object3D) {}

  init(context: ComponentContext): void {
    this.context = context;
    this.reapplyConfig();
  }
  reapplyConfig(): void {
    this.unwire();
    const context = this.context;
    if (!context) return;
    const path = context.registry.getPathForNode(this.node) ?? this.node.name;
    this.writer = createSignalWriter(context.signalStore, `component:ToolSeat:${path}`, 'component', { slotContext: path });
    for (const field of ['SignalRelease', 'SignalTake'] as const) {
      let initial = true;
      const wire = wireBoolSignal(context.signalStore, this[field], (value, apply) => {
        if (field === 'SignalRelease') {
          this.releaseLevel = value;
          if (initial || apply?.replay) this.releaseBefore = value;
        } else {
          this.takeLevel = value;
          if (initial || apply?.replay) this.takeBefore = value;
        }
      }, undefined, context.reapply, { instance: this, field });
      initial = false;
      this.offs.push(wire.unsubscribe);
    }
    slotDeclare(this, 'SignalOccupied', 'feedback', { initial: false });
    this.baseline();
  }
  baseline(): void { this.releaseBefore = this.releaseLevel; this.takeBefore = this.takeLevel; }

  change(robot: RVRobotIK, action: 'take' | 'release'): ToolChangeResult {
    if (!this.Robot || this.Robot !== robot) return { ok: false, code: 'tool-change-invalid-tool' };
    return requestToolChange(robot, this.node, action, this.ToleranceMm);
  }
  tick(occupied?: boolean): void {
    const release = this.releaseLevel && !this.releaseBefore;
    const take = this.takeLevel && !this.takeBefore;
    this.baseline();
    if (this.isOwner && this.Robot) {
      // Deterministic ordering if both commands arrive in one tick.
      if (release) this.trigger('release');
      if (take) this.trigger('take');
    }
    if (occupied !== undefined) this.publishOccupied(occupied);
  }
  publishOccupied(occupied: boolean): void {
    if (this.publishedOccupied === occupied) return;
    this.publishedOccupied = occupied;
    slotWrite(this, 'SignalOccupied', this.SignalOccupied, occupied, this.writer);
  }
  private trigger(action: 'release' | 'take'): void {
    const result = this.change(this.Robot!, action);
    this.clearRefusal();
    if (result.ok) return;
    // ToolChangeFailure union of rv-robot-tool-change-port.ts (Problems scan: UNION_CODE_EXPRESSIONS).
    this.refusalId = `${result.code}:${this.node.uuid}`;
    reportProblem({ id: this.refusalId, code: result.code,
      severity: 'warning', title: 'Tool change refused', detail: `${this.node.name}: ${action}`,
      nodePath: this.context?.registry.getPathForNode(this.node) ?? this.node.name });
  }
  /** One refusal per seat: replaced by the next command, retired on success, reconfiguration and dispose. */
  private clearRefusal(): void {
    if (this.refusalId) clearProblem(this.refusalId);
    this.refusalId = null;
  }
  private unwire(): void {
    this.publishedOccupied = undefined;
    for (const off of this.offs) off();
    this.offs.length = 0;
    slotUndeclare(this, 'SignalOccupied');
    this.clearRefusal();
  }
  dispose(): void { this.unwire(); this.context = null; this.writer = null; }
}

registerComponent({ type: 'ToolSeat', schema: RVToolSeat.schema,
  capabilities: { authorable: true, pick: 'select', ui: { category: 'robotics' } }, // addable in the asset editor (plan-2554)
  create: node => new RVToolSeat(node) });
