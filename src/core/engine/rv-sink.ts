// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Object3D } from 'three';
import { AABB } from './rv-aabb';
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';
import type { RVTransportManager } from './rv-transport-manager';
import type { ComponentSchema, ComponentContext, RVComponent } from './rv-component-registry';
import type { SignalStore } from './rv-signal-store';
import type { SignalReapplyRegistry } from './rv-signal-reapply-registry';
import { registerComponent, loadSchemaFromSpec } from './rv-component-registry';
import { debug } from './rv-debug';
import { wireBoolSignal } from './rv-signal-wiring';
import { slotCommand, slotTryRead } from './rv-slot-io';

/**
 * RVSink - Removes MUs that overlap with this sink's AABB.
 *
 * In Unity, Sink uses OnTriggerEnter to delete MUs.
 * In WebViewer, we use explicit AABB overlap checks.
 *
 * `Delete` (Unity parity, Sink.cs): a PLC output slot. When wired, `DeleteMus`
 * follows the signal level. Because `markOverlapping` runs every tick on the
 * current MU AABBs, Unity's semantics follow from the level alone: while false
 * MUs collect in the sink; the first tick after a rising edge deletes every MU
 * lying in it (physics bodies included — their AABB is refreshed every tick);
 * while true each entering MU is deleted at once. Unwired, the authored
 * `DeleteMus` stands unchanged.
 *
 * `Dissolve` / `DestroyFadeTime` (Unity parity, Sink.cs): a consumed MU burns away
 * over `DestroyFadeTime` seconds instead of vanishing hard. The MU is consumed
 * exactly as without the effect (counted once, out of transport, sensors, grips
 * and picking at once) — only its picture is kept by the transport manager until
 * the burn ends. `?effects=off` and instanced MUs without a clone path delete at once.
 */
export class RVSink implements RVComponent {
  // Loaded from the rv-ODT specification (schema/v1/rv-odt.json, plan-187).
  static readonly schema: ComponentSchema = loadSchemaFromSpec('Sink');

  readonly node: Object3D;
  readonly aabb: AABB;
  isOwner = true;
  DeleteMus = true;
  DeleteOnlyTag = '';
  /** Burn the consumed MU away instead of removing it at once. */
  Dissolve = false;
  /** Duration of the dissolve in seconds (used when Dissolve is true). */
  DestroyFadeTime = 0.6;
  /** `Delete` slot: resolved signal address (after resolveComponentRefs) or null. */
  Delete: string | null = null;

  private _signalStore: SignalStore | null = null;
  private _transport: RVTransportManager | null = null;
  private _reapply: SignalReapplyRegistry | undefined;
  /** DeleteMus as authored — the value an unwired, neutralized slot returns to. */
  private _authoredDeleteMus = true;
  /** Store subscription + re-apply slot of `Delete`; released in dispose(). */
  private _unsubDelete: (() => void) | null = null;

  accepts(mu: RVMovingUnit | InstancedMovingUnit): boolean {
    return this.DeleteMus && (!this.DeleteOnlyTag || mu.node.userData.tag === this.DeleteOnlyTag);
  }

  /** Callback when a MU is consumed */
  onConsumed?: (mu: RVMovingUnit | InstancedMovingUnit, sink: RVSink) => void;
  private readonly consumedListeners = new Set<(mu: RVMovingUnit | InstancedMovingUnit) => void>();

  subscribeConsumed(cb: (mu: RVMovingUnit | InstancedMovingUnit) => void): () => void {
    this.consumedListeners.add(cb);
    return () => { this.consumedListeners.delete(cb); };
  }

  notifyConsumed(mu: RVMovingUnit | InstancedMovingUnit): void {
    this.onConsumed?.(mu, this);
    for (const cb of this.consumedListeners) cb(mu);
  }

  dispose(): void {
    this.consumedListeners.clear();
    this._unwireDelete();
    this._signalStore = null;
    this._transport = null;
  }

  constructor(node: Object3D, aabb: AABB) {
    this.node = node;
    this.aabb = aabb;
  }

  init(context: ComponentContext): void {
    // Register in transport manager
    context.transportManager.sinks.push(this);
    this._signalStore = context.signalStore;
    this._transport = context.transportManager;
    this._reapply = context.reapply;
    this._authoredDeleteMus = this.DeleteMus;
    this._wireDelete();
    if (this.Dissolve) void context.transportManager.ensureRetirer();
    debug('loader', `Sink: ${this.node.name}`);
  }

  /**
   * Mark MUs that overlap this sink for removal.
   * Uses XZ-only overlap (same as transport surfaces) because MUs sit ON
   * surfaces and their Y-axis AABB may not intersect the sink's BoxCollider.
   * Skips gripped MUs — they are controlled by the Grip system.
   * Grid buffers supply count explicitly; only [0, count) is read.
   *
   * Passive loads (plan-516) are never in `mus`: consuming a carrier takes its
   * whole load tree with it (the loads are children of the carrier's node). A
   * pre-placed carrier is only detached, so a simulation reset restores it
   * together with its loads from their snapshots.
   */
  markOverlapping(mus: (RVMovingUnit | InstancedMovingUnit)[], count?: number): void {
    if (!this.isOwner) return; // Server controls MU removal in multiuser
    for (let i = 0; i < (count ?? mus.length); i++) {
      let mu = mus[i];
      if (!this.accepts(mu)) continue;
      if (mu.markedForRemoval) continue;
      if (!mu.isInstanced && (mu as RVMovingUnit).isGripped) continue;
      if (this.aabb.overlapsXZ(mu.aabb)) {
        // `Dissolve`: the transport manager keeps the consumed MU's picture for `DestroyFadeTime` seconds (promotion and bookkeeping: lazy rv-mu-retire.ts)
        if (this.Dissolve && this.DestroyFadeTime > 0 && this._transport) mu = this._transport.prepareRetire(mu, this.DestroyFadeTime);
        mu.markedForRemoval = true;
        this.notifyConsumed(mu);
      }
    }
  }

  /**
   * Re-wire the `Delete` slot after its reference changed (late resolution of a
   * reference into placed content, editor edit). An edit of `DeleteMus` while
   * the slot is unwired becomes the new authored value.
   */
  reapplyConfig(fieldName?: string): void {
    if (!this._signalStore) return;
    if (fieldName === 'DeleteMus') {
      if (typeof this.Delete !== 'string') this._authoredDeleteMus = this.DeleteMus;
      return;
    }
    if (fieldName !== undefined && fieldName !== 'Delete') return;
    // A value a viewer binding commanded into the unwired slot must survive the
    // re-wire — the binding still holds it (same rule as Lamp).
    const direct = slotTryRead(this._signalStore, this, 'Delete', null);
    this._unwireDelete();
    if (typeof this.Delete !== 'string') this.DeleteMus = this._authoredDeleteMus;
    this._wireDelete();
    if (direct !== undefined && typeof this.Delete !== 'string') slotCommand(this, 'Delete', direct === true);
  }

  /** Level setter (the per-tick overlap check turns the level into Unity's edge
   *  + continuous behaviour). Unwired, the slot is declared bindable (SlotIO)
   *  and neutralizes back to the authored DeleteMus. */
  private _wireDelete(): void {
    if (!this._signalStore) return;
    const wired = wireBoolSignal(this._signalStore, this.Delete,
      (v) => { this.DeleteMus = v; }, `Sink "${this.node.name}": Delete`,
      this._reapply, { instance: this, field: 'Delete', unbound: this._authoredDeleteMus });
    this._unsubDelete = wired.unsubscribe;
  }

  private _unwireDelete(): void {
    this._unsubDelete?.();
    this._unsubDelete = null;
  }

  /** Update AABB world position */
  updateAABB(): void {
    this.aabb.update();
  }
}

// Self-register for auto-discovery by scene loader
registerComponent({
  type: 'Sink',
  schema: RVSink.schema,
  needsAABB: true,
  capabilities: {
    authorable: true,   // addable in the asset editor (schema-complete)
    // 'merge' (plan-753 F6): a sink is static geometry — it only destroys MUs
    // that arrive. It sat in the old exclusion list only because Source/Sink
    // were listed together; the OLD pipelines keep the `keep` behaviour via
    // `LEGACY_KEEP_OVERRIDE` (rv-freeze-static.ts) until plan-753 Phase 4b removed it.
    bake: 'merge',
    ui: { badge: '#ef5350', tooltip: 'des-component' },
  },
  create: (node, aabb) => new RVSink(node, aabb!),
});
