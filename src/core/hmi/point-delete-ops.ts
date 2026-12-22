// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { Object3D } from 'three';
import { pointDeletePlan, type PointDeleteOptions } from '../engine/rv-point-consumers';
import { placedWholeValueEdit } from '../engine/rv-reference-live-writer';
import { freshOpId } from '../ops/rv-op-utils';
import type { RvSetFieldOp } from '../ops/rv-unified-ops';

/** Plan before writing anything; the caller applies these ops and the removal in ONE transaction. */
export function pointDeleteOps(registry: NodeRegistry, roots: readonly Object3D[], boundary: Object3D | null | undefined,
  options: PointDeleteOptions = {}): RvSetFieldOp[] {
  const plan = pointDeletePlan(registry, roots, options);
  if (plan.reason) throw new Error(plan.reason);
  return plan.edits.map(edit => {
    const stored = placedWholeValueEdit(registry, edit.node, 'IKPath', 'Path', edit.value, boundary);
    if ('error' in stored) throw new Error(stored.error);
    return { id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'setField',
      nodePath: registry.getPathForNode(edit.node)!, componentType: 'IKPath', fieldName: 'Path',
      value: stored.value, prev: edit.prev };
  });
}
