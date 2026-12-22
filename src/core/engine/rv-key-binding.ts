// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { getRawOdtDef, loadSchemaFromSpec, registerComponent, type ComponentContext, type RVComponent } from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import { createSignalWriter, type SignalWriter } from './rv-signal-store';
import { slotDeclare, slotUndeclare, slotWrite } from './rv-slot-io';
import { isEditableEvent } from '../rv-editable-target';
import { keyEventBelongsToViewer } from './rv-selection-manager';

/** Choices are read from the canonical schema, shared by normalization and the Inspector. */
export const KEY_BINDING_CODES: readonly string[] = Object.freeze(
  [...((getRawOdtDef('KeyBinding')?.properties?.Keys as { items?: { enum?: string[] } } | undefined)?.items?.enum ?? [])],
);

interface KeyboardHost {
  readonly scope: HTMLElement | null;
  readonly isPrimary: boolean;
  active: boolean;
}
const hosts = new WeakMap<object, KeyboardHost>();

/** One shared hold set per binding, with an identified operator writer. */
export class RVKeyBinding implements RVComponent {
  static readonly schema = loadSchemaFromSpec('KeyBinding');
  static readonly bindings: RVKeyBinding[] = [];
  static clearAll(): void { for (const component of [...this.bindings]) component.dispose(); }

  /** Feature activation installs context data before any component is constructed. */
  static setHost(events: object, host: KeyboardHost): void { hosts.set(events, host); }
  static suspendHost(events: object, suspended: boolean): void {
    const host = hosts.get(events);
    if (host) host.active = !suspended;
    for (const binding of this.bindings) if (binding.belongsTo(events)) {
      binding.detachKeyboard();
      if (!suspended) binding.installKeyboard();
    }
  }
  static clearFor(events: object): void {
    for (const binding of [...this.bindings]) if (binding.belongsTo(events)) binding.dispose();
  }
  static removeHost(events: object): void { this.clearFor(events); hosts.delete(events); }

  isOwner = true;
  Enabled = true;
  Keys: string[] = ['KeyZ', 'ArrowLeft'];
  Mode: 'Momentary' | 'Toggle' = 'Momentary';
  Signal: string | null = null;
  private context?: ComponentContext;
  private writer: SignalWriter | null = null;
  private readonly held = new Set<string>();
  private active = false;
  private publishedAddress: string | null = null;
  private detach?: () => void;

  constructor(readonly node: Object3D) {}
  belongsTo(events: object): boolean { return this.context?.events === events; }

  init(ctx: ComponentContext): void {
    this.detachKeyboard();
    this.context = ctx;
    this.node.userData._rvType = 'KeyBinding';
    const path = ctx.registry?.getPathForNode(this.node) ?? NodeRegistry.computeNodePath(this.node);
    this.writer = ctx.signalStore
      ? createSignalWriter(ctx.signalStore, `hmi:keybinding:${path}`, 'hmi', { slotContext: path }) : null;
    slotDeclare(this, 'Signal', 'feedback', { initial: false });
    if (!RVKeyBinding.bindings.includes(this)) RVKeyBinding.bindings.push(this);
    this.reapplyConfig();
  }

  reapplyConfig(): void {
    this.release();
    this.Enabled = this.Enabled !== false;
    const keys = Array.isArray(this.Keys) ? this.Keys : [];
    this.Keys = [...new Set(keys.filter(key => KEY_BINDING_CODES.includes(key)))].slice(0, 3);
    if (!this.Keys.length) this.Keys = [...RVKeyBinding.schema.Keys.default as string[]];
    if (this.Mode !== 'Toggle') this.Mode = 'Momentary';
    this.detachKeyboard();
    this.installKeyboard();
  }

  onOwnershipChanged(isOwner: boolean): void { this.isOwner = isOwner; if (!isOwner) this.release(); }

  /** Release while the old signal reference and writer still exist. */
  release(): void {
    this.held.clear();
    if (this.active) this.write(false);
  }

  dispose(): void {
    this.detachKeyboard();
    slotUndeclare(this);
    this.context = undefined;
    this.writer = null;
    const index = RVKeyBinding.bindings.indexOf(this);
    if (index !== -1) RVKeyBinding.bindings.splice(index, 1);
  }

  private installKeyboard(): void {
    const events = this.context?.events;
    const host = events ? hosts.get(events) : undefined;
    if (this.detach || !this.Enabled || !host?.active) return;
    const doc = host.scope?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    const win = doc?.defaultView;
    if (!doc || !win) return;
    const down = (event: KeyboardEvent): void => {
      if (!this.Enabled || !this.isOwner || !host.active || event.repeat || event.isComposing
        || event.ctrlKey || event.altKey || event.metaKey || isEditableEvent(event)
        || !keyEventBelongsToViewer(event, host.scope, host.isPrimary)
        || !this.Keys.includes(event.code) || this.held.has(event.code)) return;
      this.held.add(event.code);
      this.write(this.Mode === 'Toggle' ? !this.active : true);
      event.preventDefault();
    };
    const up = (event: KeyboardEvent): void => {
      // A release may arrive after focus moved into an editor or another viewer.
      // It can end an existing hold, but can never start or toggle one there.
      if (!this.held.delete(event.code)) return;
      if (this.Mode === 'Momentary' && !this.held.size) this.write(false);
      if (keyEventBelongsToViewer(event, host.scope, host.isPrimary)) event.preventDefault();
    };
    const blur = (): void => this.release();
    const visibility = (): void => { if (doc.visibilityState !== 'visible') this.release(); };
    win.addEventListener('keydown', down, true);
    win.addEventListener('keyup', up, true);
    win.addEventListener('blur', blur);
    doc.addEventListener('visibilitychange', visibility);
    this.detach = () => {
      win.removeEventListener('keydown', down, true);
      win.removeEventListener('keyup', up, true);
      win.removeEventListener('blur', blur);
      doc.removeEventListener('visibilitychange', visibility);
    };
  }

  private detachKeyboard(): void { this.release(); this.detach?.(); this.detach = undefined; }

  private write(value: boolean): void {
    if (this.active === value) return;
    this.active = value;
    if (value) {
      const store = this.context?.signalStore;
      const name = typeof this.Signal === 'string' ? store?.exactNameForPath(this.Signal) : undefined;
      this.publishedAddress = name && store?.getType(name) === 'PLCInputBool' ? this.Signal : null;
    }
    slotWrite(this, 'Signal', this.publishedAddress, value, this.writer);
    if (!value) this.publishedAddress = null;
  }
}

registerComponent({
  type: 'KeyBinding', displayName: 'Key Binding', schema: RVKeyBinding.schema,
  capabilities: { authorable: true, pick: 'none', bake: 'merge', ui: { category: 'input', filter: 'Key Bindings' } },
  create: node => new RVKeyBinding(node),
});
