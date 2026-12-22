// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { RvOp } from './rv-unified-ops';
import type { NativeEditOptions } from '../project/rv-native-consent-protocol';

import { nativeDefinition } from '../engine/rv-native-code-probe';
export { nativeDefinition } from '../engine/rv-native-code-probe';
export { intakeNativeEditIfPresent } from './rv-native-edit-admission';

/** Simulate ordered definition writes without loading the consent implementation. */
export function hasNativeEditOp(viewer: Pick<RVViewer, 'registry'>, op: RvOp, options?: NativeEditOptions): boolean {
  const states = new Map<string, Record<string, unknown>>();
  const visit = (item: RvOp): boolean => {
    if (item.kind === 'composite') return item.ops.some(visit);
    if ((item.kind !== 'setField' && item.kind !== 'addComponent') || item.componentType !== 'ParametricComponent') return false;
    const node = viewer.registry?.getNode(item.nodePath);
    if (!node) return false;
    const state = states.get(item.nodePath) ?? { ...node.userData.realvirtual?.ParametricComponent };
    if (item.kind === 'setField') {
      if (item.fieldName !== 'Code' && item.fieldName !== 'Runtime') return false;
      state[item.fieldName] = item.value;
    } else Object.assign(state, item.fields);
    states.set(item.nodePath, state);
    return nativeDefinition(options?.nativeDefinition ?? state);
  };
  return visit(op);
}

/** Replay also restores unset fields and may enable a stored native definition. */
export function hasNativeFieldReplay(viewer: Pick<RVViewer, 'registry'>, ops: readonly RvOp[]): boolean {
  return ops.some(op => op.kind === 'composite' ? hasNativeFieldReplay(viewer, op.ops)
    : (op.kind === 'setField' || op.kind === 'unsetField') && op.componentType === 'ParametricComponent'
      && (nativeDefinition(viewer.registry?.getNode(op.nodePath)?.userData.realvirtual?.ParametricComponent)
        || op.kind === 'setField' && op.fieldName === 'Runtime' && op.value !== undefined && op.value !== 'Sandbox'));
}
