// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { RvOp } from './rv-unified-ops';
import { nativeDefinition } from '../engine/rv-native-code-probe';

/** Probe the target as well as the write, without simulating op state eagerly. */
export function mayEditNative(viewer: Pick<RVViewer, 'registry'>, op: RvOp, definition?: unknown): boolean {
  if (op.kind === 'composite') return op.ops.some(child => mayEditNative(viewer, child, definition));
  if ((op.kind !== 'setField' && op.kind !== 'unsetField' && op.kind !== 'addComponent')
      || op.componentType !== 'ParametricComponent') return false;
  return nativeDefinition(definition) || op.kind === 'addComponent' && nativeDefinition(op.fields)
    || op.kind === 'setField' && op.fieldName === 'Runtime' && nativeDefinition({ Runtime: op.value })
    || nativeDefinition(viewer.registry?.getNode(op.nodePath)?.userData.realvirtual?.ParametricComponent);
}

