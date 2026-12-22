// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { RvOp } from './rv-unified-ops';
import { applyForward } from '../hmi/scene/rv-scene-executors';
import { intakeNativeBytes } from '../engine/rv-native-byte-intake';
import { pathInPlacedContent } from '../engine/rv-reference-scope';
import { hasNativeFieldReplay } from './rv-native-op-check';
import { hasNativeByteInput } from '../engine/rv-native-byte-admission';

/** Legacy scene field logs are persisted data, distinct from external overlays.
 * Replay their family fields through the existing executor after the load join;
 * all other scene operations already went through materialise(). */
export function replayNativeByteFields(viewer: RVViewer, ops: readonly RvOp[], isCurrent = () => true): Promise<void> | undefined {
  if (!hasNativeFieldReplay(viewer, ops)) return;
  const openId = viewer.documentOpenId, root = viewer.currentModelRoot;
  const current = () => isCurrent() && viewer.documentOpenId === openId && viewer.currentModelRoot === root;
  const fields: Extract<RvOp, { kind: 'setField' | 'unsetField' }>[] = [];
  const visit = (op: RvOp): void => {
    if (op.kind === 'composite') { op.ops.forEach(visit); return; }
    if ((op.kind === 'setField' || op.kind === 'unsetField') && op.componentType === 'ParametricComponent') fields.push(op);
  };
  ops.forEach(visit);
  return (async () => {
    for (const op of fields) {
      if (!current()) return;
      if ('nodePath' in op && !pathInPlacedContent(op.nodePath, viewer.registry)) {
        await applyForward(op, { viewer });
        if (!current()) return;
      }
    }
    if (hasNativeByteInput({ root })) {
      await intakeNativeBytes(openId, { root }, false, current);
      if (!current()) return;
    }
  })();
}
