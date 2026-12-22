// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Shared-view state for React: whether this viewer follows an operator's camera.
 *
 * The multiuser plugin writes it, `SharedViewBanner` reads it through
 * `useSyncExternalStore`. A leaf on purpose: the banner is in the startup path,
 * the multiuser plugin is not, and the banner needs nothing but this snapshot.
 */

export interface SharedViewSnapshot {
  following: boolean;
  operatorName: string;
  operatorId: string;
  onUnfollow: () => void;
}

type SharedViewListener = () => void;

const listeners = new Set<SharedViewListener>();
let snapshot: SharedViewSnapshot = {
  following: false,
  operatorName: '',
  operatorId: '',
  onUnfollow: () => {},
};

export function subscribeSharedView(listener: SharedViewListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getSharedViewSnapshot(): SharedViewSnapshot {
  return snapshot;
}

/** Replace the snapshot and notify every subscriber. Called by the multiuser plugin only. */
export function setSharedViewSnapshot(next: SharedViewSnapshot): void {
  snapshot = next;
  for (const l of listeners) l();
}
