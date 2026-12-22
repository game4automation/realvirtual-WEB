// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { SHARE_BUNDLE_GENERATOR, writeShareBundle } from '../../src/core/share/rv-share-bundle';
import { shareGlbBytes } from './share-glb-fixture';

const placed = (): ArrayBuffer => shareGlbBytes({
  scenes: [{ nodes: [0] }],
  nodes: [{ name: 'R1', extras: { realvirtual: { AssetReference: { assetId: 'doc_robot' }, PlacementMeta: {} } } }],
});

/** A VALID package: the main document, the robot it places and the edge between them. */
export async function containerBytes(): Promise<ArrayBuffer> {
  const root = new Uint8Array(placed());
  const robot = new Uint8Array(shareGlbBytes({ scenes: [{ nodes: [0] }], nodes: [{ name: 'Agilus' }] }));
  const written = await writeShareBundle({
    root: 'root', shareMeta: { generator: SHARE_BUNDLE_GENERATOR }, placements: 1,
    documents: [
      { id: 'root', assetId: 'root', name: 'Cell', origin: 'project', bytes: root },
      { id: 'd1', assetId: 'doc_robot', name: 'Agilus', origin: 'project', bytes: robot },
    ],
    resolve: [{ from: 'root', ref: { kind: 'doc', assetId: 'doc_robot' }, to: 'd1' }],
  });
  const out = new Uint8Array(written.byteLength);
  let at = 0;
  for (const part of written.parts) { out.set(part, at); at += part.byteLength; }
  return out.buffer;
}
