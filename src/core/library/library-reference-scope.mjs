// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Platform-independent qualifier rule used by the viewer and delivery planner. */
export function isQualifiedRef(ref) {
  return ref?.providerId === 'library-projects' && typeof ref.sourceId === 'string' && ref.sourceId !== '';
}

/** A placement's content belongs to its qualified library; otherwise scope is inherited. */
export function scopeOfQualifiedRef(ref) {
  return isQualifiedRef(ref) ? { providerId: ref.providerId, sourceId: ref.sourceId } : null;
}
