// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Vector3, type Object3D } from 'three';
import { loadSchemaFromSpec, registerComponent, type ComponentContext, type RVComponent } from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import { createSignalWriter, type SignalWriter } from './rv-signal-store';
import { slotDeclare, slotUndeclare, slotWrite } from './rv-slot-io';
import { wireBoolSignal } from './rv-signal-wiring';
import type { SignalApplyContext } from './rv-signal-reapply-registry';
import { readSizeExtents } from './rv-coordinate-utils';

/** Zone state and signal I/O only. The runtime tests the local zone and restores the body pose. */
export class RVResetZone implements RVComponent {
  static readonly schema = loadSchemaFromSpec('ResetZone');
  static readonly resets: RVResetZone[] = [];
  static clearAll(): void { for (const component of [...this.resets]) component.dispose(); }

  isOwner = true;
  private suspended = false;
  Enabled = true;
  ZoneSize = new Vector3(200, 60, 60);
  /** Runtime glTF handedness, still in mm; applySchema converted it once. */
  ZoneCenter = new Vector3();
  ResetTarget: Object3D | null = null;
  DelayMs = 800;
  DrainedSignal: string | null = null;
  ResetSignal: string | null = null;
  private context?: ComponentContext;
  private writer: SignalWriter | null = null;
  private unsubscribeReset?: () => void;
  private drainedAtMs: number | null = null;
  private publishedAddress: string | null = null;
  private resetLevel: boolean | undefined;
  private requested = false;

  constructor(readonly node: Object3D) {}

  belongsTo(events: ComponentContext['events']): boolean { return this.context?.events === events; }
  get drained(): boolean { return this.drainedAtMs !== null; }
  /** Local glTF size in mm. Never convert sizes as a position or capture a world frame. */
  get zoneSizeLocalMm(): Vector3 { return readSizeExtents(this.ZoneSize, RVResetZone.schema.ZoneSize.sizeExtents).local; }

  init(ctx: ComponentContext): void {
    this.context = ctx;
    this.node.userData._rvType = 'ResetZone';
    const path = ctx.registry?.getPathForNode(this.node) ?? NodeRegistry.computeNodePath(this.node);
    this.writer = ctx.signalStore
      ? createSignalWriter(ctx.signalStore, `component:ResetZone:${path}`, 'component', { slotContext: path }) : null;
    slotDeclare(this, 'DrainedSignal', 'feedback', { initial: false });
    if (!RVResetZone.resets.includes(this)) RVResetZone.resets.push(this);
    this.reapplyConfig();
  }

  reapplyConfig(): void {
    this.unsubscribeReset?.();
    this.unsubscribeReset = undefined;
    this.reset();
    this.Enabled = this.Enabled !== false;
    this.DelayMs = Number.isFinite(this.DelayMs) ? Math.min(10000, Math.max(0, this.DelayMs)) : 800;
    for (const field of ['ZoneSize', 'ZoneCenter'] as const) {
      const value = this[field];
      const fallback = field === 'ZoneSize' ? { x: 200, y: 60, z: 60 } : { x: 0, y: 0, z: 0 };
      const vector = new Vector3();
      for (const axis of ['x', 'y', 'z'] as const) {
        const n = value?.[axis];
        vector[axis] = typeof n === 'number' && Number.isFinite(n) ? n : fallback[axis];
        if (field === 'ZoneSize') vector[axis] = Math.max(0, vector[axis]);
      }
      this[field] = vector;
    }
    const ctx = this.context;
    if (!ctx?.signalStore || this.suspended) return;
    this.resetLevel = undefined;
    const resetAddress = this.typedAddress(this.ResetSignal, 'PLCOutputBool');
    this.unsubscribeReset = wireBoolSignal(ctx.signalStore, resetAddress,
      (value, apply) => this.receiveReset(value, apply), undefined, ctx.reapply,
      { instance: this, field: 'ResetSignal' }).unsubscribe;
    // Direct bindings establish their edge baseline at bind/reconnect too.
    if (!resetAddress) slotDeclare(this, 'ResetSignal', 'setter', {
      apply: (value, apply) => this.receiveReset(value === true, apply), edgeBase: true, reapply: ctx.reapply,
      neutral: () => { this.resetLevel = undefined; this.requested = false; },
    });
  }

  reportDrained(nowMs: number): boolean {
    if (!this.context || !this.Enabled || !this.isOwner || this.suspended || this.drained || !Number.isFinite(nowMs)) return false;
    this.drainedAtMs = nowMs;
    this.publishedAddress = this.typedAddress(this.DrainedSignal, 'PLCInputBool');
    slotWrite(this, 'DrainedSignal', this.publishedAddress, true, this.writer);
    return true;
  }

  resetDue(nowMs: number): boolean {
    return this.Enabled && this.isOwner && !this.suspended && this.drainedAtMs !== null
      && Number.isFinite(nowMs) && nowMs - this.drainedAtMs >= this.DelayMs;
  }

  /** Consume a genuine control edge once. Initial/reset/reconnect levels never request. */
  consumeResetRequest(): boolean {
    const result = this.requested && this.Enabled && this.isOwner && !this.suspended;
    this.requested = false;
    return result;
  }

  setSuspended(value: boolean): void { this.suspended = value; this.reapplyConfig(); }

  reset(): void {
    if (this.drained) slotWrite(this, 'DrainedSignal', this.publishedAddress, false, this.writer);
    this.drainedAtMs = null;
    this.publishedAddress = null;
    this.requested = false;
  }

  dispose(): void {
    this.reset();
    this.unsubscribeReset?.();
    this.unsubscribeReset = undefined;
    slotUndeclare(this);
    this.context = undefined;
    this.writer = null;
    const index = RVResetZone.resets.indexOf(this);
    if (index !== -1) RVResetZone.resets.splice(index, 1);
  }

  private receiveReset(value: boolean, apply?: SignalApplyContext): void {
    if (this.Enabled && this.isOwner && this.resetLevel === false && value && !apply?.replay) this.requested = true;
    this.resetLevel = value;
  }

  private typedAddress(value: unknown, type: 'PLCInputBool' | 'PLCOutputBool'): string | null {
    const store = this.context?.signalStore;
    const name = typeof value === 'string' ? store?.exactNameForPath(value) : undefined;
    return name && store?.getType(name) === type ? value as string : null;
  }
}

registerComponent({
  type: 'ResetZone', displayName: 'Reset Zone', schema: RVResetZone.schema,
  capabilities: { authorable: true, pick: 'select', bake: 'merge', ui: { category: 'physics', filter: 'Reset Zones' } },
  create: node => new RVResetZone(node),
});
