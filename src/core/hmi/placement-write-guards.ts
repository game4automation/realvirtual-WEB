// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Edit admission loads with command implementations, never with the descriptor. */
import { componentFieldRefusal, fieldWriteRefusalOf, registerFieldWriteCommand } from '../engine/rv-component-registry';
import { registerFieldCandidateCheck } from '../engine/rv-field-candidate-checks';
import type { RVViewer } from '../rv-viewer';
import type { SetFieldOp, UnsetFieldOp } from './scene/rv-scene-edits';
import { assetReferenceIdentityKey } from '../engine/rv-asset-reference';
import { PLACEMENT_ENABLED_WRITE_REFUSAL } from './placement-commands';
import { activeTcpShapeRefusal } from '../engine/rv-placement-sockets';
import { isReleased } from '../rv-release-gate';
export { PLACEMENT_ENABLED_WRITE_REFUSAL } from './placement-commands';

declare module './scene/rv-scene-edits' {
  interface SetFieldOp {
    /** Awaited placement switch; absolute target address, also for an outer override write. */
    placementEnabledAddress?: string;
  }
  interface UnsetFieldOp {
    /** Same structural execution on undo, redo and reset as the original switch. */
    placementEnabledAddress?: string;
  }
}

registerFieldWriteCommand('AssetReference', 'enabled', 'placement.setEnabled');

/** Admission is cold: ordinary component edits and resets stay synchronous. */
// Eager dispatch contract (implemented by placement-write-loader):
// Include the previous bag: removing an override can enable its placement.
// This is only a conservative dispatch test; the lazy guard owns validation.
// Both executor lineages use the same synchronous admission seam.

/** A reference replacement is still the socket attach/detach path. A switch uses the command. */
export function enabledOverrideRefusal(data: Readonly<Record<string, unknown>>, changes: Record<string, unknown>): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(changes, 'byAddress')) return undefined;
  const before = (data.byAddress ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
  const after = (changes.byAddress ?? {}) as typeof before;
  for (const address of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const oldNested = before[address]?.AssetOverrides ?? {}, newNested = after[address]?.AssetOverrides ?? {};
    const nested = enabledOverrideRefusal(oldNested, { byAddress: newNested.byAddress });
    if (nested) return nested;
    const a = before[address]?.AssetReference ?? {}, b = after[address]?.AssetReference ?? {};
    // A replacement plus a switch is refused too: socket reconciliation owns
    // reference identity, while placement.setEnabled owns the remembered base.
    const replaced = assetReferenceIdentityKey(a) !== assetReferenceIdentityKey(b);
    if ((a.enabled === false) !== (b.enabled === false)
      && (!replaced || (assetReferenceIdentityKey(a) !== 'null' && assetReferenceIdentityKey(b) !== 'null'))) {
      return PLACEMENT_ENABLED_WRITE_REFUSAL;
    }
  }
  return undefined;
}
registerFieldCandidateCheck('AssetOverrides', (data, changes): Record<string, string> => {
  const reason = enabledOverrideRefusal(data, changes);
  return reason ? { byAddress: reason } : {};
});

/** Op-level guard covers legacy histories and direct document writers, before any mutation. */
export function refuseUnawaitedPlacementEdit(viewer: RVViewer, op: SetFieldOp | UnsetFieldOp, inverse: boolean): void {
  if (op.placementEnabledAddress) return;
  if (op.componentType === 'AssetReference' && op.fieldName === 'enabled') throw new Error(PLACEMENT_ENABLED_WRITE_REFUSAL);
  if (op.componentType.replace(/_\d+$/, '') === 'AssetSocket') {
    // plan-2807 fix-3 #6: a direct ActiveTcp op (legacy history, direct writer, undo/redo) passes
    // the owner and shape rule (node-identity 14), not the resolution check: a replayed stored
    // value stays verbatim even while its tool content is pending or replaced (node-identity 4).
    if (op.fieldName !== 'ActiveTcp' || !isReleased('robot.namedTcps')) return;
    const node = viewer.registry?.getNode(op.nodePath);
    if (!node || !viewer.registry) return; // no node: no socket owner to check
    const reason = activeTcpShapeRefusal(inverse ? op.prev : op.kind === 'setField' ? op.value : undefined,
      { registry: viewer.registry, node });
    if (reason) throw new Error(reason);
    return;
  }
  if (!['AssetOverrides', 'RobotIK'].includes(op.componentType.replace(/_\d+$/, ''))) return;
  const node = viewer.registry?.getNode(op.nodePath);
  const data = node?.userData.realvirtual?.[op.componentType] ?? {};
  const value = inverse ? op.prev : op.kind === 'setField' ? op.value : undefined;
  const reason = componentFieldRefusal(op.componentType, data, { [op.fieldName]: value }, op.nodePath,
    node && viewer.registry ? { registry: viewer.registry, node } : undefined);
  if (reason) throw new Error(reason);
}

/** One cold dispatch handles both a structural op and admission of a generic op. */
export async function applyPlacementOp(viewer: RVViewer, op: SetFieldOp | UnsetFieldOp, inverse: boolean): Promise<boolean> {
  if (op.placementEnabledAddress) {
    const { applyPlacementEnabledEdit } = await import('./placement-enabled-command-impl');
    await applyPlacementEnabledEdit(viewer, op, inverse);
    return true;
  }
  refuseUnawaitedPlacementEdit(viewer, op, inverse);
  return false;
}

/** Refuse an entire generic reset before its optimistic overlay pruning or first op. */
export function resetRefusal(type: string, data: Record<string, unknown>, changes: Record<string, unknown>, context?: import('../engine/rv-component-registry').FieldWriteContext): string | undefined {
  return Object.keys(changes).map(field => fieldWriteRefusalOf(type.replace(/_\d+$/, ''), field)).find(Boolean)
    ?? componentFieldRefusal(type, data, changes, '', context);
}

/** Only a possible placement switch waits before its first optimistic mutation. */
export function placementWriteReady(type: string, data: unknown, changes: Record<string, unknown>, _viewer: RVViewer | null, _retry: () => void, refuse?: (reason: string) => void, nodePath = ''): boolean {
  const node = _viewer?.registry?.getNode(nodePath);
  const reason = resetRefusal(type, (data ?? {}) as Record<string, unknown>, changes, node && _viewer?.registry ? { registry: _viewer.registry, node } : undefined);
  if (reason) refuse?.(reason);
  return !reason;
}

