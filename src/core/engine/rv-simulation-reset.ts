// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-simulation-reset.ts — the `SimulationReset` component (plan-2319).
 *
 * A node with a control slot `SignalReset` (PLCOutputBool, rising edge) and an
 * optional feedback slot `SignalResetDone` (PLCInputBool, pulse), so that a PLC,
 * an ST program or an MQTT source can put the simulation back into its start
 * state through the registered `sim.reset` command. Done pulses after every
 * completed reset in this viewer, whatever triggered it, even with no request
 * from this instance.
 *
 * This module is the MARKER only: schema fields, slot declarations, the identified
 * Done writer and the per-module instance hub. It has no behaviour and no viewer
 * import (plugins 2). The edge detection, the lockout, the reset coordinator and
 * the Done pulse live in the on-demand feature `simulation-reset`
 * (`src/features/simulation-reset-runtime.ts`), which this module joins through
 * the hub — the same split as WebSoundEvent.
 *
 * Loaded on demand: the feature body imports this module (registering the
 * component); the embed facade loads it through `rv-lazy-core-components.ts`.
 */

import type { Object3D } from 'three';
import type { ComponentContext, ComponentSchema, RVComponent } from './rv-component-registry';
import { loadSchemaFromSpec, registerComponent } from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import { createSignalWriter, type SignalWriter } from './rv-signal-store';
import type { SignalApplyContext, SignalReapplyRegistry } from './rv-signal-reapply-registry';
import { slotDeclare, slotUndeclare, slotWrite } from './rv-slot-io';

/** Schema defaults (rv-odt.json is the source; these only guard non-finite values). */
const DEFAULT_MIN_INTERVAL = 1;
const DEFAULT_DONE_PULSE_TIME = 0.2;
/** Lower bound of `DonePulseTime` declared by the schema (`minimum`). */
const MIN_DONE_PULSE_TIME = 0.01;

const instances = new Set<RVSimulationReset>();
const listeners = new Set<(component: RVSimulationReset, ctx?: SignalApplyContext) => void>();

/** Every constructed, initialised SimulationReset of every viewer in this page. */
export function getRegisteredSimulationResets(): ReadonlySet<RVSimulationReset> { return instances; }

/**
 * Called when an instance joins, changes its configuration or leaves. `ctx` is
 * the apply context of a direct-binding (re)activation: `replay` marks a
 * re-apply / reconnect snapshot, which may only move the edge baseline.
 */
export function subscribeSimulationResetHub(cb: (component: RVSimulationReset, ctx?: SignalApplyContext) => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function notifyHub(component: RVSimulationReset, ctx?: SignalApplyContext): void {
  for (const cb of listeners) {
    try { cb(component, ctx); } catch (e) { console.error('[SimulationReset] hub listener failed:', e); }
  }
}

function finite(value: unknown, fallback: number): number {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) ? n : fallback;
}

/** SimulationReset configuration and I/O. Signal resolution belongs to resolveComponentRefs. */
export class RVSimulationReset implements RVComponent {
  static readonly schema: ComponentSchema = loadSchemaFromSpec('SimulationReset');

  readonly node: Object3D;
  isOwner = true;
  /** The loader replaces the serialized ComponentReference with its resolved signal path. */
  SignalReset: string | null = null;
  /** The loader replaces the serialized ComponentReference with its resolved signal path. */
  SignalResetDone: string | null = null;
  MinInterval = DEFAULT_MIN_INTERVAL;
  DonePulseTime = DEFAULT_DONE_PULSE_TIME;
  scene: Object3D | null = null;

  private _ctx?: ComponentContext;
  private _writer: SignalWriter | null = null;
  private _directValue?: boolean;
  private readonly _directListeners = new Set<(value: boolean, ctx?: SignalApplyContext) => void>();

  constructor(node: Object3D) {
    this.node = node;
  }

  /** Wall-clock seconds between two signal-triggered resets, at least 0. */
  get minInterval(): number {
    return Math.max(0, finite(this.MinInterval, DEFAULT_MIN_INTERVAL));
  }

  /** Simulation seconds the Done pulse stays true, at least the schema minimum. */
  get donePulseTime(): number {
    return Math.max(MIN_DONE_PULSE_TIME, finite(this.DonePulseTime, DEFAULT_DONE_PULSE_TIME));
  }

  /** Resolved PLCOutputBool control address; no component-local lookup or fallback. */
  get resetAddress(): string | null {
    return this._typedAddress(this.SignalReset, 'PLCOutputBool');
  }

  /** Resolved PLCInputBool feedback address; null = unwired (a direct binding may still listen). */
  get doneAddress(): string | null {
    return this._typedAddress(this.SignalResetDone, 'PLCInputBool');
  }

  /** True when the control slot is wired or directly bound. */
  get resetActive(): boolean { return this.resetAddress !== null || this._directValue !== undefined; }

  /** Current level of the control slot (live binding first, signals 5). */
  get resetValue(): boolean {
    const address = this.resetAddress;
    return address ? this._ctx!.signalStore.getBoolByPath(address) : this._directValue ?? false;
  }

  /** The load's store can precede RVViewer.signalStore during model construction. */
  get signalStore(): ComponentContext['signalStore'] | undefined { return this._ctx?.signalStore; }
  /** The re-apply registry of the load (the viewer's, plan-427). */
  get reapply(): SignalReapplyRegistry | undefined { return this._ctx?.reapply; }
  /** The load's registry also precedes adoption by the viewer; trash removes this membership. */
  get isRegistered(): boolean { return this._ctx?.registry.getPathForNode(this.node) != null; }

  /** Direct bindings relay through SlotIO, with no second store subscription. */
  subscribeDirectReset(cb: (value: boolean, ctx?: SignalApplyContext) => void): () => void {
    this._directListeners.add(cb);
    return () => { this._directListeners.delete(cb); };
  }

  /** Writes the Done level through the identified writer (signals 6); an empty slot writes nothing. */
  writeDone(value: boolean): void {
    slotWrite(this, 'SignalResetDone', this.doneAddress, value, this._writer);
  }

  init(ctx: ComponentContext): void {
    this._ctx = ctx;
    this.scene = ctx.scene ?? null;
    const path = NodeRegistry.computeNodePath(this.node);
    this._writer = createSignalWriter(ctx.signalStore, `component:SimulationReset:${path}`, 'component', { slotContext: path });
    // Declared even while unwired, so the inspector can bind both slots directly
    // (SlotIO). The control slot consumes edges: a binding applies its current
    // level as a silent replay, the new edge base (R10).
    slotDeclare(this, 'SignalReset', 'setter', {
      reapply: ctx.reapply,
      edgeBase: true,
      apply: (value, context) => {
        const first = this._directValue === undefined;
        this._directValue = value === true;
        if (this.resetAddress) return;
        // The runtime rewires on the bound level (edge base); a replay context
        // travels along, so a reconnect snapshot never re-arms (signals 7).
        if (first) this._republish(context);
        else for (const cb of this._directListeners) cb(this._directValue, context);
      },
      neutral: () => {
        this._directValue = undefined;
        this.reapplyConfig();
      },
    });
    slotDeclare(this, 'SignalResetDone', 'feedback', { initial: false });
    // Registration belongs to the component lifecycle, including reconstruction
    // outside a model load. Scene-ready publishes the final configuration.
    if (ctx.expectSceneReady) {
      instances.add(this);
      notifyHub(this);
    } else this.reapplyConfig();
  }

  onSceneReady(ctx: ComponentContext): void {
    this._ctx = ctx;
    this.scene = ctx.scene ?? null;
    this.reapplyConfig();
  }

  /** Republishes the configuration (inspector edit, rebind): the runtime rewires this instance. */
  reapplyConfig(): void {
    this._republish();
  }

  /** Republishes with the apply context of a direct-binding (re)activation (replay or live). */
  private _republish(ctx?: SignalApplyContext): void {
    if (!this._ctx) return;
    instances.add(this);
    notifyHub(this, ctx);
  }

  dispose(): void {
    // Leave the hub FIRST: the runtime ends an open Done pulse through the
    // identified writer and the declared slot, so both must still exist.
    if (instances.delete(this)) notifyHub(this);
    slotUndeclare(this);
    this._directValue = undefined;
    this._directListeners.clear();
    this._writer = null;
    this._ctx = undefined;
    this.scene = null;
  }

  private _typedAddress(field: unknown, type: 'PLCOutputBool' | 'PLCInputBool'): string | null {
    if (typeof field !== 'string' || !field) return null;
    const store = this._ctx?.signalStore;
    const name = store?.exactNameForPath(field);
    return name && store?.getType(name) === type ? field : null;
  }
}

registerComponent({
  type: 'SimulationReset',
  displayName: 'Simulation Reset',
  schema: RVSimulationReset.schema,
  capabilities: {
    authorable: true,
    // A root marker without geometry: it claims its node so it survives the bake
    // (bake-picking 5), merges (no chunk boundary) and is never a pick target (6).
    claimsNode: true,
    pick: 'none',
    bake: 'merge',
    ui: { filter: 'Simulation Resets', category: 'logic' },
  },
  create: (node) => new RVSimulationReset(node),
});
