// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ContextMenuStore — Generic plugin-extensible context menu system.
 *
 * Class-based store (not module singleton) so tests can create independent
 * instances. Follows the subscribe/getSnapshot pattern used by
 * LeftPanelManager and SelectionManager for useSyncExternalStore compat.
 *
 * Plugins register menu items via register(). Items are filtered by
 * condition callbacks at open() time. Errors in conditions are caught
 * and treated as false. Labels can be static strings or functions
 * evaluated eagerly at open() time.
 */

import { useSyncExternalStore } from 'react';
import type { Object3D } from 'three';
import type { PickCandidate } from '../engine/rv-raycast-manager';
import { isReleased } from '../rv-release-gate';

// ─── Types ──────────────────────────────────────────────────────────────

export interface ContextMenuTarget {
  path: string;
  node: Object3D;
  types: string[];
  extras: Record<string, unknown>;
  /** World-space hit point from the raycast (if available). */
  hitPoint?: [number, number, number];
  /** Surface normal at the hit point (if available). */
  hitNormal?: [number, number, number];
  /** One depth list per canvas open. Absent for hierarchy and tooltip menus. */
  pickCandidates?: readonly PickCandidate[];
  /** The first candidate supplies the required node/path, without a foreground hit. */
  candidatesOnly?: true;
}

/** Inline text-input row (e.g. "New group…"). Mutually exclusive with action. */
export interface ContextMenuInputSpec {
  description?: string;
  placeholder?: string;
  initialValue?: string;
  onSubmit: (value: string, target: ContextMenuTarget) => void;
}

interface RowPreview {
  onPreviewEnter?: () => void;
  onPreviewLeave?: () => void;
}

export interface ContextMenuItem extends RowPreview {
  id: string;
  label: string | ((target: ContextMenuTarget) => string);
  icon?: string;
  action?: (target: ContextMenuTarget) => void;
  /** Cascading submenu — static list or resolver evaluated at open() time. */
  children?: ContextMenuItem[] | ((target: ContextMenuTarget) => ContextMenuItem[]);
  /** Inline text-input row. When set, the item renders as a text field. */
  input?: ContextMenuInputSpec;
  /** Keyboard-shortcut hint rendered right-aligned (Blender style, e.g. 'F').
   *  While the menu is CLOSED the key binding lives with the item's owner;
   *  while it is OPEN, ContextMenuLayer chord-activates the matching item of
   *  the visible level (action items run, submenu items descend) — so S › I
   *  works without the mouse. Each step is one character with optional modifiers. */
  shortcut?: string;
  condition?: (target: ContextMenuTarget) => boolean;
  order?: number;
  danger?: boolean;
  dividerBefore?: boolean;
  /**
   * plan-499 F7: the item is a VIEW of a registry command. `ContextMenuLayer`
   * dispatches `execute(id, args(target))` — origin `ui` for a mouse click,
   * `shortcut` for the open-menu chord — instead of calling `action`. The
   * item keeps its own label and its single-character `shortcut`; the full
   * chord (`S>I`) lives on the command descriptor.
   */
  command?: ContextMenuCommand;
}

/** The command a menu item dispatches; `args` receives the right-click target (e.g. as seed). */
export interface ContextMenuCommand {
  id: string;
  args: (target: ContextMenuTarget) => unknown;
  buttonKey?: string;
}

/** Resolved item in snapshot — labels pre-resolved to strings, submenus resolved. */
export interface ResolvedContextMenuItem extends RowPreview {
  id: string;
  resolvedLabel: string;
  icon?: string;
  action?: (target: ContextMenuTarget) => void;
  /** plan-499: dispatched through the command registry by ContextMenuLayer. */
  command?: ContextMenuCommand;
  children?: ResolvedContextMenuItem[];
  input?: ContextMenuInputSpec;
  shortcut?: string;
  order: number;
  danger?: boolean;
  dividerBefore?: boolean;
}

export interface ContextMenuRegistration {
  pluginId: string;
  items: ContextMenuItem[];
}

export interface ContextMenuSnapshot {
  open: boolean;
  pos: { x: number; y: number } | null;
  target: ContextMenuTarget | null;
  items: ResolvedContextMenuItem[];
}

// ─── Store ──────────────────────────────────────────────────────────────

const CLOSED_SNAPSHOT: ContextMenuSnapshot = Object.freeze({
  open: false,
  pos: null,
  target: null,
  items: Object.freeze([]) as unknown as ResolvedContextMenuItem[],
});

export class ContextMenuStore {
  /** pluginId -> ContextMenuItem[] */
  private _registrations = new Map<string, ContextMenuItem[]>();
  private _listeners = new Set<() => void>();
  private _snapshot: ContextMenuSnapshot = CLOSED_SNAPSHOT;
  private _preview?: ResolvedContextMenuItem;

  // ─── Registration API ──────────────────────────────────────────────

  /** Register menu items for a plugin. Replaces existing items for same pluginId. */
  register(reg: ContextMenuRegistration): void {
    this._registrations.set(reg.pluginId, reg.items);
  }

  /** Remove all items for a plugin. Closes menu if items from that plugin are showing. */
  unregister(pluginId: string): void {
    // Resolved items don't track plugin ownership. Conservatively close on removal.
    if (this._registrations.delete(pluginId)) this.close();
  }

  // ─── Open / Close ──────────────────────────────────────────────────

  get wantsPickCandidates(): boolean {
    return isReleased('selection.selectOther') && this._registrations.has('select-other');
  }

  /** A blocker has no target for normal registrations. Never run their resolvers here. */
  openCandidates(pos: { x: number; y: number }, candidates: readonly PickCandidate[]): boolean {
    if (!this.wantsPickCandidates || !candidates.length) return false;
    const { node, path, types } = candidates[0];
    const target: ContextMenuTarget = {
      node, path, types, extras: node.userData.realvirtual ?? {},
      pickCandidates: candidates, candidatesOnly: true,
    };
    return this.openItems(pos, target, this._registrations.get('select-other')!);
  }

  /** Focus and mouse can overlap. A late leave must not cancel a newer row. */
  preview(item: ResolvedContextMenuItem): void {
    if (!this._snapshot.open || !item.onPreviewEnter || this._preview === item) return;
    this.endPreview();
    this._preview = item;
    try {
      item.onPreviewEnter();
    } catch (error) {
      if (this._preview === item) this._preview = undefined;
      console.warn(`[ContextMenu] Preview enter '${item.id}' failed`, error);
    }
  }

  endPreview(item?: ResolvedContextMenuItem): void {
    const active = this._preview;
    if (!active || (item && item !== active)) return;
    this._preview = undefined;
    try {
      active.onPreviewLeave?.();
    } catch (error) {
      console.warn(`[ContextMenu] Preview leave '${active.id}' failed`, error);
    }
  }

  /**
   * Open the context menu at the given position for the given target.
   * Filters items by condition (try/catch), resolves function labels,
   * sorts by order. If zero items pass, menu stays closed.
   */
  open(pos: { x: number; y: number }, target: ContextMenuTarget): boolean {
    const items: ContextMenuItem[] = [];
    for (const regItems of this._registrations.values()) {
      items.push(...regItems);
    }
    return this.openItems(pos, target, items);
  }

  /**
   * Open the menu with an explicit item list, bypassing plugin registrations.
   * Used by keyboard shortcuts that surface one submenu's content directly at
   * the cursor (e.g. G → the Group picker). Same resolution rules as open().
   */
  openItems(pos: { x: number; y: number }, target: ContextMenuTarget, items: ContextMenuItem[]): boolean {
    const resolved = this._resolveItems(items, target);

    // Don't open if no items matched
    if (resolved.length === 0) return false;

    // Sort by order (stable sort)
    resolved.sort((a, b) => a.order - b.order);

    this._replace({ open: true, pos, target, items: resolved });
    return this._snapshot.target === target;
  }

  /**
   * Resolve items recursively: filter by condition (errors → false), resolve
   * function labels, resolve submenu children (resolver errors → empty), sort
   * children by order. Items whose resolved children are empty AND that have
   * neither an action nor an input are dropped — this auto-hides submenu
   * parents when nothing inside them is applicable.
   */
  private _resolveItems(items: ContextMenuItem[], target: ContextMenuTarget): ResolvedContextMenuItem[] {
    const resolved: ResolvedContextMenuItem[] = [];
    for (const item of items) {
      // Evaluate condition with error isolation
      if (item.condition) {
        try {
          if (!item.condition(target)) continue;
        } catch {
          continue; // Errors treated as false
        }
      }

      // Resolve label eagerly
      let resolvedLabel: string;
      if (typeof item.label === 'function') {
        try {
          resolvedLabel = item.label(target);
        } catch {
          resolvedLabel = '(error)';
        }
      } else {
        resolvedLabel = item.label;
      }

      // Resolve submenu children (resolver errors → empty list)
      let children: ResolvedContextMenuItem[] | undefined;
      if (item.children) {
        let childItems: ContextMenuItem[];
        if (typeof item.children === 'function') {
          try {
            childItems = item.children(target);
          } catch {
            childItems = [];
          }
        } else {
          childItems = item.children;
        }
        children = this._resolveItems(childItems, target);
        children.sort((a, b) => a.order - b.order);
      }

      // Drop submenu parents that resolved empty and have no own behavior
      if (item.children && (!children || children.length === 0) && !item.action && !item.input && !item.command) {
        continue;
      }

      resolved.push({
        id: item.id,
        resolvedLabel,
        icon: item.icon,
        action: item.action,
        ...(item.command ? { command: item.command } : {}),
        ...(item.onPreviewEnter && { onPreviewEnter: item.onPreviewEnter, onPreviewLeave: item.onPreviewLeave }),
        children,
        input: item.input,
        shortcut: item.shortcut,
        order: item.order ?? 100,
        danger: item.danger,
        dividerBefore: item.dividerBefore,
      });
    }
    return resolved;
  }

  // ─── Keyboard chords ───────────────────────────────────────────────

  /**
   * Item of the currently VISIBLE menu level whose `shortcut` matches the
   * pressed key (case-insensitive) and all modifiers. First match in
   * display order wins. Returns null while the menu is closed.
   */
  findByShortcut(key: string, modifiers: KeyboardEventInit = {}): ResolvedContextMenuItem | null {
    if (!this._snapshot.open || key.length !== 1) return null;
    const names = ['ctrl', 'alt', 'shift', 'meta'] as const;
    const active = names.filter(mod => modifiers[`${mod}Key`]);
    for (const item of this._snapshot.items) {
      if (!item.shortcut) continue;
      const parts = item.shortcut.toLowerCase().split('+');
      if (parts.pop() === key.toLowerCase() && parts.length === active.length
        && active.every(mod => parts.includes(mod))) return item;
    }
    return null;
  }

  /**
   * Replace the visible items with a submenu item's (already resolved)
   * children — the chord equivalent of hovering into the submenu, Blender
   * style: the menu narrows to that level in place. Returns false when the
   * item is not in the current level or has no children.
   */
  descendInto(id: string): boolean {
    if (!this._snapshot.open) return false;
    const item = this._snapshot.items.find((i) => i.id === id);
    if (!item?.children?.length) return false;
    this._replace({ ...this._snapshot, items: item.children });
    return true;
  }

  /** Close the context menu. Idempotent — double close does not notify twice. */
  close(): void {
    if (!this._snapshot.open) return;
    this._replace(CLOSED_SNAPSHOT);
  }

  // ─── React External Store API ──────────────────────────────────────

  /** Subscribe for React (useSyncExternalStore compatible). Returns unsubscribe. */
  subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  };

  /** Get snapshot for React (useSyncExternalStore compatible). */
  getSnapshot = (): ContextMenuSnapshot => {
    return this._snapshot;
  };

  // ─── Internal ──────────────────────────────────────────────────────

  private _replace(next: ContextMenuSnapshot): void {
    // Leave belongs to the old target, listeners must see the new one.
    this.endPreview();
    this._snapshot = next;
    for (const listener of this._listeners) {
      listener();
    }
  }
}

// ─── Module-level Default Instance ───────────────────────────────────────

/** Default context menu store instance used by RVViewer and React hooks. */
export const contextMenuStore = new ContextMenuStore();

// ─── React Hook ──────────────────────────────────────────────────────────

/** React hook for consuming context menu state via useSyncExternalStore. */
export function useContextMenu(store: ContextMenuStore = contextMenuStore): ContextMenuSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
