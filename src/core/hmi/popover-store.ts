// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * popover-store.ts — Generic 3D-anchored context popover.
 *
 * A reusable concept: ANY component/plugin can pop a small panel that floats next
 * to a world-space point and follows it during orbit/drag. Content is supplied by
 * a registered React component (keyed by id), so the engine layer stays generic and
 * each feature ships its own panel (IK pathpoint, future: drive jog, sensor config…).
 *
 *   popoverContentRegistry.register('ik-target', IKTargetQuickEdit);
 *   popoverStore.show({ id: 'ik-target', getWorld: () => myWorldXYZ, onClose });
 *
 * A single <AnchoredPopover/> (mounted in App.tsx) renders the active request.
 */

import type { ComponentType } from 'react';
import { createStore } from './create-store';

interface PopoverRequestBase {
  /** Selects the registered content component + identifies the request. */
  id: string;
  /** Screen-space offset from the projected anchor (px). Default { x: 20, y: -10 }. */
  offset?: { x: number; y: number };
  /** Optional title — when set, the drag titlebar shows it + a close button
   *  (compact window), so the content can omit its own header. */
  title?: string;
  /** Full text shown as the title's tooltip (e.g. the hierarchy path when the title is the short name). */
  titleHint?: string;
  /** Called when the popover is dismissed (Escape / close / replaced). */
  onClose?: () => void;
}

export type PopoverRequest = PopoverRequestBase & (
  | { anchor?: 'world'; getWorld: () => [number, number, number] }
  | { anchor: 'toolbar'; getWorld?: never }
);

// ── Content registry (feature panels self-register) ──

class PopoverContentRegistry {
  private readonly map = new Map<string, { component: ComponentType; surface?: 'floating' | 'panel' }>();
  /** Value-heavy compact windows opt into the shared FloatingPanel surface. */
  register(id: string, component: ComponentType, options: { surface?: 'floating' | 'panel'; owner?: object | string } = {}) {
    const entry = { component, ...options };
    // Close before replacement so a mounted body cannot outlive its registration.
    if (this.map.has(id)) popoverStore.hide(id);
    this.map.set(id, entry);
    return () => {
      // An old owner's disposer must not remove a later registration.
      if (this.map.get(id) !== entry) return;
      this.map.delete(id);
      popoverStore.hide(id);
    };
  }
  get(id: string) { return this.map.get(id)?.component ?? null; }
  getSurface(id: string): 'floating' | 'panel' { return this.map.get(id)?.surface ?? 'floating'; }
}
export const popoverContentRegistry = new PopoverContentRegistry();

// ── Active request store ──

const request = createStore<PopoverRequest | null>(null);

export const popoverStore = {
  subscribe: request.subscribe,
  getSnapshot: request.getSnapshot,
  show(req: PopoverRequest): void {
    const prev = request.getSnapshot();
    request.set(() => req);
    // Replacing a different popover dismisses the old one (same id = in-place update).
    if (prev && prev.id !== req.id) prev.onClose?.();
  },

  /** Hide the active popover (optionally only if it matches `id`). */
  hide(id?: string): void {
    const prev = request.getSnapshot();
    if (!prev || (id && prev.id !== id)) return;
    request.set(() => null);
    prev.onClose?.();
  },
};
