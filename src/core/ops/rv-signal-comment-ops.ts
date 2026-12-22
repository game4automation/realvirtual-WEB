// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RvHistoryInterceptor, RvOpGuard } from './rv-document';
import type { RvOp } from './rv-unified-ops';
import { signalCommentRefusal } from '../engine/rv-signal-comment';

/** New authoring ops only. Undo, replay, and existing GLBs keep the original bytes. */
export const guardSignalComment: RvOpGuard = op => {
  for (const edit of op.kind === 'composite' ? op.ops : [op]) {
    if (edit.kind !== 'setField' && edit.kind !== 'addComponent') continue;
    if (!/^PLC(?:Input|Output)(?:Bool|Int|Float|Text)(?:_\d+)?$/.test(edit.componentType)) continue;
    const message = edit.kind === 'addComponent' ? signalCommentRefusal(edit.fields.Comment)
      : edit.fieldName === 'Comment' ? signalCommentRefusal(edit.value, edit.prev) : undefined;
    if (message) return new Error(message);
  }
  return null;
};

/** Keep the CONNECT inverse only as long as its document entry exists. A
 * restored entry without its session callback must refuse model-only undo. */
export const migrationHistory = new WeakMap<RvOp, RvHistoryInterceptor>();
const missing: RvHistoryInterceptor = async () => 'refused';

export function historyForEntry(op: RvOp, fallback: RvHistoryInterceptor | null) {
  return op.kind === 'composite' && op.meta?.journalId?.startsWith('signal-address:')
    ? migrationHistory.get(op) ?? missing : fallback;
}
