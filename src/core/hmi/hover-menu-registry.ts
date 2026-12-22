// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { ComponentType } from 'react';
import type { Object3D } from 'three';
import type { ObjectHoverState } from '../../hooks/use-hover';
import type { RVViewer } from '../rv-viewer';
import type { UIVisibilityRule } from './ui-context-store';

export interface HoverMenuContext extends ObjectHoverState {
  readonly viewer: RVViewer;
}

/** A presentation of a registered command, with no independent write callback. */
export interface HoverMenuEntry {
  readonly id: string;
  readonly label: string | ((ctx: HoverMenuContext) => string);
  readonly shortLabel?: string | ((ctx: HoverMenuContext) => string);
  /** Full English help, independent of the compact button label. */
  readonly tooltip?: string;
  /** Generic text switch or two command buttons in one stepper group. */
  readonly presentation?: 'text' | 'stepper-previous' | 'stepper-value' | 'stepper-next';
  readonly textOptions?: readonly string[];
  /** Expose both on and off states to assistive technology. */
  readonly toggle?: boolean;
  /** Registered popover content anchored at this command button in either host. */
  readonly popoverId?: string;
  /** Small session value beside the command icon in both toolbar displays. */
  readonly valueLabel?: (ctx: HoverMenuContext) => string | undefined;
  readonly shortcut?: string;
  readonly state?: (ctx: HoverMenuContext) => 'ok' | 'warn' | 'error' | 'active' | 'unknown';
  readonly icon: ComponentType<{ sx?: object }>;
  readonly appliesTo: (ctx: HoverMenuContext) => boolean;
  /** Presentation-only gate (e.g. no explicit target); command rules still apply. */
  readonly disabledReason?: (ctx: HoverMenuContext) => string | undefined;
  /** Keep a disabled action visible so its command's reason can be read in the tooltip. */
  readonly showDisabled?: (ctx: HoverMenuContext) => boolean;
  /** Keep a readout visible while its command publishes asynchronous progress. */
  readonly keepOpen?: boolean;
  readonly command: { readonly id: string; readonly args: (ctx: HoverMenuContext) => unknown };
  readonly order?: number;
  /** Entries with the same group sit together; a divider separates consecutive groups. */
  readonly group?: string;
  /** The main action of its provider: shown with the accent, at most one per provider. */
  readonly primary?: boolean;
  readonly visibilityRule?: UIVisibilityRule;
}

export interface HoverMenuOptions {
  /** Compact object identity for the bottom placement; the first provider that names it wins. */
  readonly identity?: (ctx: HoverMenuContext) => { name: string; kind: string } | undefined;
  /** Names the hovered object in the menu's leading label; the first provider with a title wins. */
  readonly title?: (ctx: HoverMenuContext) => string | undefined;
  /** The object the menu is attached to (centred above its screen bounds) instead of the pointer. */
  readonly anchor?: (ctx: HoverMenuContext) => Object3D | undefined;
}

/** Context-menu registration pattern: providers replace their own contributions.
 * Registrations are viewer-local; dispose them on plugin deactivation. Display
 * rules never decide whether the provider participates in the model lifecycle. */
export class HoverMenuRegistry {
  private providers = new Map<string, readonly HoverMenuEntry[]>();
  private options = new Map<string, HoverMenuOptions>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private suppressors = new Set<object>();
  private pins = new Map<object, { ctx: HoverMenuContext; providers?: readonly string[] }>();
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  getSnapshot = (): number => this.revision;
  get size(): number { return this.providers.size; }
  get suppressed(): boolean { return this.suppressors.size > 0; }
  changed = (): void => { this.revision++; for (const fn of this.listeners) fn(); };
  /** Pins override selection/hover in both displays. Re-pinning activates an owner
   * again; releasing the latest pin restores its predecessor. Dispose every pin.
   * An optional provider filter limits entries and identity/anchor metadata alike. */
  pinContext(owner: object, ctx: HoverMenuContext, opts?: { providers?: readonly string[] }): () => void {
    const owned = { ctx, providers: opts?.providers && [...opts.providers] };
    this.pins.delete(owner);
    this.pins.set(owner, owned);
    this.changed();
    return () => {
      if (this.pins.get(owner) !== owned) return;
      const effective = this.effectiveContext();
      this.pins.delete(owner);
      if (effective === owned) this.changed();
    };
  }
  /** Null means normal selection/hover; suppression still hides pinned entries. */
  effectiveContext(): { ctx: HoverMenuContext; providers?: readonly string[] } | null {
    let effective: ReturnType<HoverMenuRegistry['effectiveContext']> = null;
    for (const pin of this.pins.values()) effective = pin;
    return effective;
  }
  /** Continuous scene gestures suspend the whole surface, including other providers. */
  suppress(owner: object, active: boolean): void {
    const before = this.suppressors.size;
    if (active) this.suppressors.add(owner); else this.suppressors.delete(owner);
    if (before !== this.suppressors.size) this.changed();
  }

  register(providerId: string, entries: readonly HoverMenuEntry[], options?: HoverMenuOptions): () => void {
    // Own the array so an older registration's disposer cannot remove a retry.
    const owned = [...entries];
    this.providers.set(providerId, owned);
    if (options) this.options.set(providerId, options); else this.options.delete(providerId);
    this.changed();
    return () => {
      if (this.providers.get(providerId) !== owned) return;
      this.providers.delete(providerId);
      this.options.delete(providerId);
      this.changed();
    };
  }

  /** The leading label for the hovered object, from the first provider that names it. */
  titleFor(ctx: HoverMenuContext): string | undefined { return this.firstOption(ctx, 'title'); }

  identityFor(ctx: HoverMenuContext): { name: string; kind: string } | undefined { return this.firstOption(ctx, 'identity'); }

  /** The object the menu attaches to, from the first provider that names one. */
  anchorFor(ctx: HoverMenuContext): Object3D | undefined { return this.firstOption(ctx, 'anchor'); }

  private firstOption<K extends keyof HoverMenuOptions>(ctx: HoverMenuContext, key: K) {
    if (this.suppressors.size) return undefined;
    const pin = this.effectiveContext();
    if (pin) ctx = pin.ctx;
    for (const [provider, options] of this.options) {
      if (pin?.providers && !pin.providers.includes(provider)) continue;
      try { const value = options[key]?.(ctx); if (value) return value as ReturnType<NonNullable<HoverMenuOptions[K]>>; }
      catch { /* see applicable() */ }
    }
    return undefined;
  }

  applicable(ctx: HoverMenuContext): Array<HoverMenuEntry & { label: string; displayState?: ReturnType<NonNullable<HoverMenuEntry['state']>> }> {
    const result: ReturnType<HoverMenuRegistry['applicable']> = [];
    if (this.suppressors.size) return result;
    const pin = this.effectiveContext();
    if (pin) ctx = pin.ctx;
    for (const [provider, entries] of this.providers) {
      if (pin?.providers && !pin.providers.includes(provider)) continue;
      for (const entry of entries) {
        try {
          if (entry.appliesTo(ctx)) result.push({ ...entry, id: `${provider}:${entry.id}`,
            label: typeof entry.label === 'function' ? entry.label(ctx) : entry.label,
            displayState: entry.state?.(ctx) });
        } catch { /* One unavailable provider must not hide another provider. */ }
      }
    }
    return result.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }
}

const registries = new WeakMap<RVViewer, HoverMenuRegistry>();
export function hoverMenuFor(viewer: RVViewer): HoverMenuRegistry {
  let registry = registries.get(viewer);
  if (!registry) { registry = new HoverMenuRegistry(); registries.set(viewer, registry); }
  return registry;
}
