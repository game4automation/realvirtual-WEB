// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The JSON editor's expand window in the panel registry (plan-2578 P4, W3/W11).
 *
 * A context window of ONE JSON field: the target is the field's identity — its
 * Monaco model URI (`JsonFieldContext.uri`: node, component and field), never
 * the reused test id (Codex N2). The field's "Expand editor" button and the
 * window's X / Escape are views of `ui.panel.toggle` / `ui.panel.close
 * {panelId:'json-editor', target}`; an agent can list, open and close it the
 * same way. The expand state stays in the field (its Monaco model lives
 * there): a shown field hands this opener its expand slot while it is mounted.
 *
 * ONE expansion at a time, as the one `json-editor` FloatingPanel (its geometry,
 * stack entry and mount id) implies: expanding a second field closes the first
 * (committing it, as its X does), so two fields never share one window.
 *
 * The expanded field is ONE identity held here, synchronously (plan-2578 fix 7,
 * Codex N2) — not read back from the fields' rendered state: two requests before
 * the next render cannot both expand, and a field renders expanded exactly when
 * it is this identity. A request is validated before anything changes: a
 * refused open (an unknown or read-only field) leaves the expanded field open
 * and uncommitted (commands-mcp 2).
 *
 * Registered with this module, which loads with the first JSON field.
 */

import { useCallback, useSyncExternalStore } from 'react';
import { registerStoreWindow } from '../register-window';

export const JSON_EDITOR_WINDOW = 'json-editor';

/** A shown field, as its opener sees it. */
export interface JsonExpandSlot {
  /** Why the field cannot expand now (e.g. read-only); undefined when it can. */
  expandRefusal(): string | undefined;
  /** Commit what was typed — the field is about to collapse, as its X always did. */
  commit(): void;
}

const slots = new Map<string, JsonExpandSlot>();
const listeners = new Set<() => void>();
/** The one expanded field (its identity), or null. */
let expanded: string | null = null;

function notify(): void { for (const fn of [...listeners]) fn(); }
function subscribeJsonExpand(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }

/** The expanded field's identity, or null. */
export const expandedJsonField = (): string | null => expanded;

/** Collapse the expanded field, committing it first. */
function collapse(): void {
  const id = expanded;
  if (id === null) return;
  slots.get(id)?.commit();
  expanded = null;
  notify();
}

/** A shown field offers its expand slot; the returned release takes it back (and its expansion). */
export function offerJsonExpandSlot(fieldId: string, slot: JsonExpandSlot): () => void {
  slots.set(fieldId, slot);
  notify();
  return () => {
    if (slots.get(fieldId) !== slot) return;
    slots.delete(fieldId);
    if (expanded === fieldId) expanded = null; // the field is gone; its own unmount path commits
    notify();
  };
}

/** True while this field is the expanded one; re-renders on every change. */
export function useJsonFieldExpanded(fieldId: string): boolean {
  const get = useCallback(() => expanded === fieldId, [fieldId]);
  return useSyncExternalStore(subscribeJsonExpand, get, get);
}

registerStoreWindow(JSON_EDITOR_WINDOW, {
  kind: 'context',
  title: 'JSON editor',
  targetRequired: 'Pass the JSON field as target',
  shown: () => expanded ?? undefined,
  subscribe: subscribeJsonExpand,
  close: collapse,
  open: (target) => {
    const slot = slots.get(target!);
    if (!slot) return `No JSON field '${target}' is shown`;
    // Validate first: a refusal changes nothing, the expanded field stays as it is.
    const refusal = slot.expandRefusal();
    if (refusal) return refusal;
    if (expanded === target) return;
    collapse();
    expanded = target!;
    notify();
  },
});