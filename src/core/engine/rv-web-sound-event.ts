// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { ComponentContext, ComponentSchema, RVComponent } from './rv-component-registry';
import { loadSchemaFromSpec, registerComponent } from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import { slotDeclare, slotUndeclare } from './rv-slot-io';
import type { SignalApplyContext } from './rv-signal-reapply-registry';
import { clearProblem, reportProblem, WEB_SOUND_EVENT_NO_SIGNAL_CODE } from '../hmi/problems-store';

export type WebSoundEventEdge = 'Rising' | 'Falling' | 'Both';
export type WebSoundEventSound = 'Cut' | 'Click' | 'Clack' | 'Valve' | 'Beep' | 'Custom';
export type WebSoundEventRender = 'Auto' | 'Synth';

const events = new Set<RVWebSoundEvent>();
const listeners = new Set<(component: RVWebSoundEvent) => void>();
export function getRegisteredWebSoundEvents(): ReadonlySet<RVWebSoundEvent> { return events; }
export function subscribeWebSoundEventHub(cb: (component: RVWebSoundEvent) => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
function notifyHub(component: RVWebSoundEvent): void {
  for (const cb of listeners) {
    try { cb(component); } catch (e) { console.error('[WebSoundEvent] hub listener failed:', e); }
  }
}

/** WebSoundEvent configuration. Signal resolution belongs to resolveComponentRefs. */
export class RVWebSoundEvent implements RVComponent {
  static readonly schema: ComponentSchema = loadSchemaFromSpec('WebSoundEvent');

  readonly node: Object3D;
  isOwner = true;
  /** The loader replaces the serialized ComponentReference with its resolved signal path. */
  Signal: string | null = null;
  Edge: WebSoundEventEdge = 'Rising';
  Clip = '';
  Sound: WebSoundEventSound = 'Cut';
  Volume = 1;
  MinInterval = 0.05;
  Render: WebSoundEventRender = 'Auto';
  scene: Object3D | null = null;

  private _ctx?: ComponentContext;
  private _directValue?: boolean;
  private readonly _directListeners = new Set<(value: boolean, ctx?: SignalApplyContext) => void>();
  private readonly _problemId: string;

  constructor(node: Object3D) {
    this.node = node;
    this._problemId = `${WEB_SOUND_EVENT_NO_SIGNAL_CODE}:${node.uuid}`;
  }

  get edge(): WebSoundEventEdge {
    return this.Edge === 'Falling' || this.Edge === 'Both' ? this.Edge : 'Rising';
  }

  get sound(): WebSoundEventSound {
    switch (this.Sound) {
      case 'Click': case 'Clack': case 'Valve': case 'Beep': case 'Custom': return this.Sound;
      default: return 'Cut';
    }
  }

  get volume(): number {
    const value = Number(this.Volume ?? 1);
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
  }

  /** Simulation seconds, as declared by the schema. */
  get minInterval(): number {
    const value = Number(this.MinInterval ?? 0.05);
    return Number.isFinite(value) ? Math.max(0, value) : 0.05;
  }

  get render(): WebSoundEventRender { return this.Render === 'Synth' ? 'Synth' : 'Auto'; }

  /** Resolved PLCOutputBool slot only; no component-local path lookup or fallback. */
  get signalAddress(): string | null {
    if (typeof this.Signal !== 'string' || !this.Signal) return null;
    const store = this._ctx?.signalStore;
    const name = store?.exactNameForPath(this.Signal);
    return name && store?.getType(name) === 'PLCOutputBool' ? this.Signal : null;
  }

  get active(): boolean { return this.signalAddress !== null || this._directValue !== undefined; }
  get signalValue(): boolean {
    const address = this.signalAddress;
    return address ? this._ctx!.signalStore.getBoolByPath(address) : this._directValue ?? false;
  }

  /** Direct bindings relay through SlotIO, with no second store subscription. */
  subscribeDirectSignal(cb: (value: boolean, ctx?: SignalApplyContext) => void): () => void {
    this._directListeners.add(cb);
    return () => { this._directListeners.delete(cb); };
  }
  /** The load's store can precede RVViewer.signalStore during model construction. */
  get signalStore(): ComponentContext['signalStore'] | undefined { return this._ctx?.signalStore; }
  /** The load's registry also precedes adoption by the viewer; trash removes this membership. */
  get isRegistered(): boolean { return this._ctx?.registry.getPathForNode(this.node) != null; }

  init(ctx: ComponentContext): void {
    this._ctx = ctx;
    this.scene = ctx.scene ?? null;
    slotDeclare(this, 'Signal', 'setter', {
      reapply: ctx.reapply,
      edgeBase: true,
      apply: (value, context) => {
        const first = this._directValue === undefined;
        this._directValue = value === true;
        if (this.signalAddress) return;
        if (first) this.reapplyConfig(); // publish the bound level as the new edge base
        else for (const cb of this._directListeners) cb(this._directValue, context);
      },
      neutral: () => {
        this._directValue = undefined;
        this.reapplyConfig();
      },
    });
    // Registration belongs to the component lifecycle, including reconstruction
    // outside a model load. Scene-ready will publish the final configuration.
    if (ctx.expectSceneReady) {
      events.add(this);
      notifyHub(this);
    } else this.reapplyConfig();
  }

  onSceneReady(ctx: ComponentContext): void {
    this._ctx = ctx;
    this.scene = ctx.scene ?? null;
    this.reapplyConfig();
  }

  reapplyConfig(): void {
    if (!this._ctx) return;
    events.add(this);
    notifyHub(this);
    if (this.active) {
      clearProblem(this._problemId);
      return;
    }
    reportProblem({
      id: this._problemId,
      severity: 'warning',
      code: WEB_SOUND_EVENT_NO_SIGNAL_CODE,
      title: `WebSoundEvent on "${this.node.name}" has no boolean PLC output`,
      detail: 'Bind Signal to a PLCOutputBool component. Until then this sound event stays silent.',
      nodePath: NodeRegistry.computeNodePath(this.node),
    });
  }

  dispose(): void {
    slotUndeclare(this);
    this._directValue = undefined;
    if (events.delete(this)) notifyHub(this);
    this._directListeners.clear();
    clearProblem(this._problemId);
    this._ctx = undefined;
    this.scene = null;
  }
}

registerComponent({
  type: 'WebSoundEvent',
  schema: RVWebSoundEvent.schema,
  capabilities: {
    authorable: true,
    claimsNode: true,
    pick: 'none',
    bake: 'merge',
  },
  create: (node) => new RVWebSoundEvent(node),
});
