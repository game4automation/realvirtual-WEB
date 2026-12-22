// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { setViewLockPolicy, type ViewLockPolicy } from './rv-view-lock-policy';

export interface ViewBootRequest {
  readonly restricted: boolean;
  readonly entry: string | null;
}
const requests = new WeakMap<object, ViewBootRequest>();
const documentRequests = new WeakMap<object, ViewBootRequest>();
const EMPTY: ViewBootRequest = Object.freeze({ restricted: false, entry: null });
/** Captured once per viewer, before any panel renders; URL edits cannot lift the lock. */
export function initializeViewBoot(viewer: object, request: ViewBootRequest, initialPolicy?: ViewLockPolicy): void {
  if (requests.has(viewer)) return;
  requests.set(viewer, Object.freeze({ ...request }));
  if (request.restricted && initialPolicy) setViewLockPolicy(initialPolicy);
}
export function getViewBootRequest(viewer: object): ViewBootRequest { return documentRequests.get(viewer) ?? requests.get(viewer) ?? EMPTY; }
/** A document capability may override the URL request for its lifetime. */
export function setDocumentViewRequest(viewer: object, request: ViewBootRequest): () => void {
  const owned = Object.freeze({ ...request });
  documentRequests.set(viewer, owned);
  return () => { if (documentRequests.get(viewer) === owned) documentRequests.delete(viewer); };
}
