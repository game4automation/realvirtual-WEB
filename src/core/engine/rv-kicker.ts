// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Vector3, type Object3D } from 'three';
import { loadSchemaFromSpec, registerComponent, type ComponentContext, type RVComponent } from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import { createSignalWriter, type SignalWriter } from './rv-signal-store';
import { slotDeclare, slotUndeclare, slotWrite } from './rv-slot-io';

/** Contact/kick execution belongs to the detail-physics runtime. Times are simulation ms. */
export class RVKicker implements RVComponent {
  static readonly schema = loadSchemaFromSpec('Kicker');
  static readonly kickers: RVKicker[] = [];
  static clearAll(): void { for (const component of [...this.kickers]) component.dispose(); }

  isOwner = true;
  private suspended = false;
  Enabled = true;
  KickSpeed = 4000;
  MinIntervalMs = 80;
  Direction: 'Normal' | 'Axis' = 'Normal';
  /** Unitless glTF local direction. applySchema has already converted handedness. */
  Axis = new Vector3(0, 0, 1);
  HitSignal: string | null = null;
  private context?: ComponentContext;
  private writer: SignalWriter | null = null;
  private lastHitMs = -Infinity;
  private pulsing = false;
  private publishedAddress: string | null = null;

  constructor(readonly node: Object3D) {}

  belongsTo(events: ComponentContext['events']): boolean { return this.context?.events === events; }

  init(ctx: ComponentContext): void {
    this.context = ctx;
    this.node.userData._rvType = 'Kicker';
    const path = ctx.registry?.getPathForNode(this.node) ?? NodeRegistry.computeNodePath(this.node);
    this.writer = ctx.signalStore
      ? createSignalWriter(ctx.signalStore, `component:Kicker:${path}`, 'component', { slotContext: path }) : null;
    slotDeclare(this, 'HitSignal', 'feedback', { initial: false });
    this.reapplyConfig();
    if (!RVKicker.kickers.includes(this)) RVKicker.kickers.push(this);
  }

  reapplyConfig(): void {
    this.reset();
    this.Enabled = this.Enabled !== false;
    this.KickSpeed = Number.isFinite(this.KickSpeed) ? Math.min(10000, Math.max(0, this.KickSpeed)) : 4000;
    this.MinIntervalMs = Number.isFinite(this.MinIntervalMs) ? Math.min(1000, Math.max(0, this.MinIntervalMs)) : 80;
    if (this.Direction !== 'Axis') this.Direction = 'Normal';
    const { x, y, z } = this.Axis;
    const length = Math.hypot(x, y, z);
    // Keep an authored zero editable in Axis mode. It uses the normal at contact.
    this.Axis = length > 0 && Number.isFinite(length)
      ? new Vector3(x / length, y / length, z / length) : new Vector3();
  }

  /** Clear last tick's pulse BEFORE checking this tick's contacts (never per substep). */
  clearHitPulse(): void {
    if (!this.pulsing) return;
    this.pulsing = false;
    slotWrite(this, 'HitSignal', this.publishedAddress, false, this.writer);
    this.publishedAddress = null;
  }

  /** True admits one kick. Repeated contacts within MinIntervalMs are rejected. */
  reportHit(nowMs: number): boolean {
    if (!this.context || !this.Enabled || !this.isOwner || this.suspended || !Number.isFinite(nowMs)
      || nowMs - this.lastHitMs < this.MinIntervalMs) return false;
    this.lastHitMs = nowMs;
    this.pulsing = true;
    this.publishedAddress = this.typedHitAddress();
    slotWrite(this, 'HitSignal', this.publishedAddress, true, this.writer);
    return true;
  }

  setSuspended(value: boolean): void { this.suspended = value; this.reset(); }

  /** Runtime simulation reset: clear feedback and debounce, including while paused. */
  reset(): void { this.clearHitPulse(); this.lastHitMs = -Infinity; }

  dispose(): void {
    this.reset();
    slotUndeclare(this);
    this.writer = null;
    this.context = undefined;
    const index = RVKicker.kickers.indexOf(this);
    if (index !== -1) RVKicker.kickers.splice(index, 1);
  }

  private typedHitAddress(): string | null {
    const store = this.context?.signalStore;
    const name = typeof this.HitSignal === 'string' ? store?.exactNameForPath(this.HitSignal) : undefined;
    return name && store?.getType(name) === 'PLCInputBool' ? this.HitSignal : null;
  }
}

registerComponent({
  type: 'Kicker', displayName: 'Kicker', schema: RVKicker.schema,
  capabilities: { authorable: true, pick: 'select', bake: 'merge', ui: { category: 'physics', filter: 'Kickers' } },
  create: node => new RVKicker(node),
});
