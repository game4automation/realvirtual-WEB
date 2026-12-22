// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { refuseAddInPlacedContent, type PlacedContentRegistry } from '../../engine/rv-placed-content';
import { freshOpId, type AddNodeOp, type NodeSpec } from './rv-scene-edits';

/** Validate the parent before allocating an op or minting its identity. */
export function makeAddNodeOp(registry: PlacedContentRegistry | null | undefined, spec: NodeSpec): AddNodeOp {
  const refusal = refuseAddInPlacedContent(registry, spec.parentPath);
  if (refusal) throw new Error(refusal);
  return {
    id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'addNode',
    nodePath: `${spec.parentPath}/${spec.name}`, spec,
  };
}
