// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { NodeRegistry } from '../engine/rv-node-registry';
import type { SnapPoint, SnapPointRegistry } from '../engine/rv-snap-point-registry';
import type { LibraryCatalogEntry } from '../library/library-types';

// Kept out of snap-attach-key.ts: the picker popup is in the startup path and
// loads this only when an entry is picked (LOP #918, eager-source-graph).
/** Shared by the picker and library drop. A name alone only identifies a
 *  snap when it is unique on a known placement. */
export function buildSnapAttachArgs(
  target: SnapPoint,
  targetId: string | null,
  snaps: SnapPointRegistry,
  nodes: Pick<NodeRegistry, 'getAddressForNode'> | null | undefined,
  entry: Pick<LibraryCatalogEntry, 'id' | 'libraryOrigin'>,
  ownSnapName?: string,
) {
  const targetSnapName = target.object3D.name;
  const unique = snaps.getByOwnerRoot(target.ownerRoot)
    .filter(sp => sp.object3D.name === targetSnapName).length === 1;
  const targetAddress = targetId && unique ? null : nodes?.getAddressForNode(target.object3D);
  if ((!targetId || !unique) && !targetAddress) return null;
  return {
    targetId, catalogId: entry.id, targetSnapName,
    ...(ownSnapName !== undefined ? { ownSnapName } : {}),
    ...(targetAddress ? { targetAddress } : {}),
    // plan-778: the same id may live in two libraries.
    ...(entry.libraryOrigin ? { libraryProjectId: entry.libraryOrigin.sourceId } : {}),
  };
}
