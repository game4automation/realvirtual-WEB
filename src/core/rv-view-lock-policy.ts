// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { appProfileReadOnlyInspector, subscribeAppProfile } from './rv-app-profile';

/** Open seam for plugins providing a restricted view. No owner means no restrictions. */
export interface ViewLockPolicy {
  /** Explicit true reopens a panel hidden by mode:viewer; other context gates still apply. */
  readonly panels?: Readonly<Record<string, boolean>>;
  readonly disableForce?: boolean;
  readonly readOnlyConnect?: boolean;
  readonly readOnlyInspector?: boolean;
  readonly hiddenComponentTypes?: readonly string[];
  /** Presence restricts every variant command; activation alone may match these ids. */
  readonly allowedVariantIds?: readonly string[];
  readonly variantCommandError?: string;
}

const EMPTY: ViewLockPolicy = Object.freeze({});
/** The owned base policy (restricted view, training scenario). */
let policy = EMPTY;
/**
 * plan-2563 F10: a document-bound edit lock (a receiver's `ShareEditLocked`). It
 * overlays the base policy as `readOnlyInspector` without taking its slot, so a
 * base owner keeps its policy and its release.
 */
let documentEditLock: string | null = null;
let effective = EMPTY;
const listeners = new Set<() => void>();

/** plan-2852 D18: an application profile that only reads in the Inspector (an overlay like the edit lock). */
let appReadOnly = false;
function recompute(): void {
  effective = (documentEditLock !== null || appReadOnly) && !policy.readOnlyInspector
    ? Object.freeze({ ...policy, readOnlyInspector: true }) : policy;
}
function notify(): void {
  for (const listener of [...listeners]) listener();
}

// The profile layer is independent of the owned base policy: it overlays, never takes its slot.
subscribeAppProfile(() => {
  const next = appProfileReadOnlyInspector();
  if (next === appReadOnly) return;
  appReadOnly = next;
  recompute();
  notify();
});

/** The effective policy: the base policy plus the document edit lock. Stable between changes. */
export const getViewLockPolicy = (): ViewLockPolicy => effective;
export function subscribeViewLockPolicy(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function setViewLockPolicy(next: ViewLockPolicy): () => void {
  policy = Object.freeze({ ...next,
    ...(next.panels && { panels: Object.freeze({ ...next.panels }) }),
    ...(next.allowedVariantIds && { allowedVariantIds: Object.freeze([...next.allowedVariantIds]) }),
    ...(next.hiddenComponentTypes && { hiddenComponentTypes: Object.freeze([...next.hiddenComponentTypes]) }),
  });
  const owned = policy;
  recompute();
  notify();
  return () => {
    if (policy !== owned) return;
    policy = EMPTY;
    recompute();
    notify();
  };
}

/** plan-2563 F10: install (reason) or release (null) the document edit lock. */
export function setDocumentEditLock(reason: string | null): void {
  if (reason === documentEditLock) return;
  documentEditLock = reason;
  recompute();
  notify();
}

/** The reason every op on an open document is refused, or null (RvDocument backstop). */
export function documentEditLockRefusal(): string | null {
  return documentEditLock;
}

export function variantCommandRefusal(id?: string): string | null {
  const allowed = policy.allowedVariantIds;
  return allowed && (id === undefined || !allowed.includes(id))
    ? policy.variantCommandError ?? 'restricted-view' : null;
}

/** Shared gate for authored component edits, including callers outside the inspector. */
export function componentMutationRefusal(): string | null {
  return policy.readOnlyInspector ? 'restricted-view' : documentEditLock;
}
