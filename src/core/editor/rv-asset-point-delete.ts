// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { AssetDocument } from './rv-asset-document';
import { assetOpHeader } from './rv-asset-ops';
import { pointDeleteOps } from '../hmi/point-delete-ops';
import type { PointDeleteOptions } from '../engine/rv-point-consumers';
import { runLeaseBlocker } from '../hmi/rv-run-lease';

/** Consumer cleanup and node removal share the document's existing history transaction. */
export async function deleteAssetNodes(
  doc: Pick<AssetDocument, 'applyOp' | 'withTransaction'>,
  viewer: RVViewer,
  nodePaths: string[],
  options: PointDeleteOptions = {},
): Promise<void> {
  const lease = runLeaseBlocker();
  if (lease) throw new Error(lease.reason);
  if (nodePaths.length === 0) return;
  const registry = viewer.registry;
  const cleanup = registry ? pointDeleteOps(registry, nodePaths.flatMap(p => {
    const node = registry.getNode(p);
    return node ? [node] : [];
  }), viewer.currentModelRoot, options) : [];
  if (nodePaths.length === 1 && cleanup.length === 0) {
    await doc.applyOp({ ...assetOpHeader(), kind: 'deleteNode', nodePath: nodePaths[0] });
    return;
  }
  await doc.withTransaction(`Delete ${nodePaths.length} objects`, async () => {
    for (const op of cleanup) await doc.applyOp(op);
    for (const nodePath of nodePaths) {
      await doc.applyOp({ ...assetOpHeader(), kind: 'deleteNode', nodePath });
    }
  });
}
