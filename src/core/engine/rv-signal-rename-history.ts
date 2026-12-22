// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RvOp, RvPrimitiveOp } from '../ops/rv-unified-ops';
import { journalIdOf } from '../ops/rv-unified-ops';
import type { RvHistoryDirection } from '../ops/rv-document';
import { isReleased } from '../rv-release-gate';
import type { SignalRenameViewerLike } from './rv-signal-rename';
import { computeSignalRenameMoves, type SignalRenameTrigger } from './rv-signal-rename-trigger';

const renamedPath = (path: string, name: string) => path.slice(0, path.lastIndexOf('/') + 1) + name;
const replacePrefix = (path: string, from: string, to: string) => path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path;

/** Old entries have no journal capable of moving CONNECT or restoring external bindings. */
export function signalScopeHistoryWouldRename(viewer: SignalRenameViewerLike, entry: RvOp, direction: RvHistoryDirection): boolean {
  if (!isReleased('signals.placementLocal') || journalIdOf(entry)) return false;
  const ops: readonly RvPrimitiveOp[] = entry.kind === 'composite' ? entry.ops : [entry];
  return ops.some((op, index) => {
    let trigger: SignalRenameTrigger;
    if (op.kind === 'renameNode') trigger = { kind: 'rename-node', nodePath: op.nodePath,
      prev: direction === 'undo' ? op.name : op.prevName, value: direction === 'undo' ? op.prevName : op.name };
    else if ((op.kind === 'setField' || op.kind === 'unsetField')
      && (op.fieldName === 'Global' && op.componentType.startsWith('PLC') || op.fieldName === 'PrefixNode' && op.componentType === 'InstanceScope')) {
      trigger = { kind: 'set-field', nodePath: op.nodePath, componentType: op.componentType, field: op.fieldName as 'Global' | 'PrefixNode',
        prev: undefined, value: direction === 'undo' ? op.prev : op.kind === 'setField' ? op.value : undefined };
    } else return false;
    // Resolve each authored path in the current end of the composite without
    // mutating a tree or guessing a same-named node elsewhere.
    if (direction === 'undo') {
      for (const later of ops.slice(index)) if (later.kind === 'renameNode') {
        trigger.nodePath = replacePrefix(trigger.nodePath, later.nodePath, renamedPath(later.nodePath, later.name));
      }
    } else {
      for (const earlier of ops.slice(0, index).reverse()) if (earlier.kind === 'renameNode') {
        trigger.nodePath = replacePrefix(trigger.nodePath, renamedPath(earlier.nodePath, earlier.name), earlier.nodePath);
      }
    }
    const node = viewer.registry?.getNode(trigger.nodePath);
    if (!node) return true; // An unresolved old target cannot safely move external names.
    if (trigger.kind === 'rename-node') trigger.prev = node.name;
    const computed = computeSignalRenameMoves(viewer, trigger);
    return computed.moves.length > 0 || computed.blockers.length > 0;
  });
}
