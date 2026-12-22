// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { keyEventBelongsToViewer } from '../core/engine/rv-selection-manager';
import { isEditableEvent } from '../core/rv-editable-target';
import { RVKeyBinding } from '../core/engine/rv-key-binding';

export class KeyBindingPlugin implements RVViewerPlugin {
  readonly id = 'key-binding';
  readonly core = true;
  private context?: PluginContext;
  private generation = 0;

  private keyboard?: Window;

  /** Capture shortcuts may run before the component listeners. Check live
   * ownership so edits, late placements and model clear need no key cache. */
  claimsKey(event: KeyboardEvent): boolean {
    const ctx = this.context;
    return !!ctx && !!this.keyboard && !event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey
      && RVKeyBinding.bindings.some(b => b.belongsTo(ctx.events) && b.Enabled && b.isOwner && b.Keys.includes(event.code))
      && !isEditableEvent(event) && keyEventBelongsToViewer(event, ctx.keyboardScope, ctx.keyboardScopeIsPrimary);
  }

  private readonly consume = (event: KeyboardEvent): void => {
    if (!this.claimsKey(event)) return;
    // Leave all same-window component listeners in charge of their signals.
    // Repeats must not scroll the page or operate a focused panel button.
    event.preventDefault();
    event.stopPropagation();
  };

  private listen(ctx?: PluginContext): void {
    this.keyboard?.removeEventListener('keydown', this.consume, true);
    this.keyboard = ctx ? ctx.keyboardScope?.ownerDocument.defaultView ?? globalThis.window : undefined;
    this.keyboard?.addEventListener('keydown', this.consume, true);
  }

  init(_viewer: RVViewer, context?: PluginContext): void {
    if (!context) return;
    this.context = context;
    // No model scan in init. Components join this viewer's host when constructed,
    // including late placements and editor additions.
    RVKeyBinding.setHost(context.events, {
      get scope() { return context.keyboardScope; },
      get isPrimary() { return context.keyboardScopeIsPrimary; },
      active: true,
    });
  }
  // The host pairs model clear with delivery of onModelLoaded. Components
  // register themselves, so there is no scene scan or readiness dependency.
  onModelLoaded(): void { this.listen(this.context); }
  onModelCleared(): void {
    this.generation++;
    this.listen();
    if (this.context) RVKeyBinding.clearFor(this.context.events);
  }
  onDeactivate(): void {
    this.generation++;
    this.listen();
    if (this.context) RVKeyBinding.suspendHost(this.context.events, true);
  }
  async onActivate(): Promise<void> {
    const ctx = this.context;
    const generation = ++this.generation;
    if (!ctx) return;
    await ctx.whenSceneReady();
    if (this.context !== ctx || generation !== this.generation) return;
    this.listen(ctx);
    RVKeyBinding.suspendHost(ctx.events, false);
  }
  dispose(): void {
    this.generation++;
    this.listen();
    if (this.context) RVKeyBinding.removeHost(this.context.events);
    this.context = undefined;
  }
}
export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('key-binding')) viewer.use(new KeyBindingPlugin(), 'core');
}
