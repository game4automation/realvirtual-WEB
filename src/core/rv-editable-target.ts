// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Shared keyboard guard, with no HMI dependencies (also used by embeds). */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof (target as Element)?.matches != 'function') return false;
  // Structural typing keeps this compatible with DOM libs predating EditContext.
  for (let el = target as (HTMLElement & { editContext?: unknown }) | null; el;) {
    if (el.editContext != null || el.isContentEditable
      || el.matches('input,textarea,select,[role=textbox],[role=searchbox],[role=combobox],[contenteditable]:not([contenteditable=false])')) return true;
    const root = el.getRootNode();
    el = (el.parentElement ?? (root as ShadowRoot).host) as typeof el;
  }
  return false;
}

/** A structural subset also accepted by shortcut predicates and test doubles. */
export interface EditableEvent {
  target: EventTarget | null;
  composedPath?: () => EventTarget[];
}

/**
 * Shadow DOM retargets event.target to the host; the path retains the editor.
 * Either source counts: the innermost path element (shadow editors) or the target
 * (events dispatched on document/window, whose path starts with a non-element).
 */
export function isEditableEvent(event: EditableEvent): boolean {
  const innermost = event.composedPath?.()[0] ?? null;
  return isEditableTarget(innermost) || (innermost !== event.target && isEditableTarget(event.target));
}

/** Capture listeners can precede the scene's keydown handler. Ask the loaded
 * feature before dispatch, without loading it for scenes without bindings. */
export function sceneClaimsKey(viewer: Pick<import('./rv-viewer').RVViewer, 'getPlugin'>, event: KeyboardEvent): boolean {
  return viewer.getPlugin?.<{ id: string; claimsKey(e: KeyboardEvent): boolean }>('key-binding')?.claimsKey(event) ?? false;
}
