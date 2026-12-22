// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * In-memory state of the shared link the page was opened with (plan-386).
 *
 * Deliberately **not persisted**. F7 is the whole point of the consumer path:
 * opening someone else's link must leave nothing behind on the visitor's
 * machine — not a draft, not an active-scene pointer, not a last-model entry,
 * and not a record of the share either. Reload the page without the parameter
 * and the visitor is back exactly where he was.
 *
 * The fetched buffer is retained for the lifetime of this shared model.
 */

import type { SharedGlbInfo } from './rv-share-meta';
import type { SharedGlbPayload } from './rv-share-fetch';
import { shareTierPolicy } from './rv-share-policy';
import { isReceiverExportLocked, subscribeReceiverRestrictions } from './rv-receiver-restrictions';

export const SHARED_MODEL_EXPORT_REFUSAL = 'Shared models cannot be exported or saved.';

/**
 * Independent of the active mode: changing modes cannot unlock a loaded demo share.
 * plan-2563 F11: also true while the open document is a receiver's model with
 * `SceneSettings.ShareExportLocked` — every save/export/copy/re-share site asks this.
 */
export function isSharedModelExportLocked(): boolean {
  return (snapshot.info !== null && shareTierPolicy(snapshot.info.tier).viewerLock) || isReceiverExportLocked();
}

export function requireSharedModelExportAllowed(): void {
  if (isSharedModelExportLocked()) throw new Error(SHARED_MODEL_EXPORT_REFUSAL);
}

export interface SharedGlbSnapshot {
  /** Set once the shared GLB is loaded and its card can be shown. */
  info: SharedGlbInfo | null;
  /** The fetched buffer for this shared model. */
  payload: SharedGlbPayload | null;
  /** A user-facing sentence when the link could not be opened (F15). */
  error: string | null;
  /** True while the shared file is being fetched. */
  loading: boolean;
}

const EMPTY: SharedGlbSnapshot = { info: null, payload: null, error: null, loading: false };

type Listener = () => void;
const listeners = new Set<Listener>();
let snapshot: SharedGlbSnapshot = EMPTY;

function notify(): void {
  for (const l of listeners) l();
}

/** Also fires when the receiver restrictions change, so export-lock readers stay current. */
export function subscribeSharedGlb(listener: Listener): () => void {
  listeners.add(listener);
  const offRestrictions = subscribeReceiverRestrictions(listener);
  return () => { listeners.delete(listener); offRestrictions(); };
}

export function getSharedGlbSnapshot(): SharedGlbSnapshot {
  return snapshot;
}

/** Mark the start of a shared-link boot — the card can show a placeholder. */
export function beginSharedGlbLoad(): void {
  snapshot = { ...EMPTY, loading: true };
  notify();
}

/** Publish the loaded share. The card appears from here on. */
export function setSharedGlb(info: SharedGlbInfo, payload: SharedGlbPayload): void {
  snapshot = { info, payload, error: null, loading: false };
  notify();
}

/**
 * Publish a failure.
 *
 * The card stays visible in this state on purpose: "this link is no longer
 * available" is information the visitor needs, and an empty viewport with a
 * console error is not.
 */
export function failSharedGlb(message: string): void {
  snapshot = { info: null, payload: null, error: message, loading: false };
  notify();
}

/** Drop the share (card dismissed, or another model opened). Frees the buffer. */
export function clearSharedGlb(): void {
  if (snapshot === EMPTY) return;
  snapshot = EMPTY;
  notify();
}
