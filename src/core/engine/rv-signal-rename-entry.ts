// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Async scope redirects. This module is entered before acquiring a document queue slot. */
import type { AssetDocument, RenameNodeResult } from '../editor/rv-asset-document';
import type { SignalRenameViewerLike } from './rv-signal-rename';
import { SIGNAL_TYPES } from './rv-signal-construction';
import { isReleased } from '../rv-release-gate';
import type { SignalRenameCoordinator, SignalRenameEnvironment } from './rv-signal-rename-coordinator';
import { getSignalRenameCoordinator, createDefaultSignalRenameEnvironment, signalRenameDocTargetForAsset } from './rv-signal-rename-coordinator';
import { computeSignalRenameMoves } from './rv-signal-rename-trigger';

export interface SignalScopeFieldArgs { nodePath: string; componentType: string; field: string; value: unknown; reset?: boolean }

/** Called by the field's owner, before an overlay or optimistic scene write exists. */
export async function applySignalScopeField(
  viewer: SignalRenameViewerLike, coordinator: SignalRenameCoordinator, env: SignalRenameEnvironment, args: SignalScopeFieldArgs,
): Promise<void> {
  const { nodePath, componentType, field, value } = args;
  if (!isReleased('signals.placementLocal')) throw new Error('Placement-local signal rename is not released.');
  if (!(field === 'Global' && SIGNAL_TYPES.includes(componentType) || field === 'PrefixNode' && componentType === 'InstanceScope')) {
    throw new Error('This field does not change a signal scope.');
  }
  if (field === 'Global' && typeof value !== 'boolean') throw new Error('Global must be a boolean.');
  if (field === 'PrefixNode' && value !== null && (!value || typeof value !== 'object' || Array.isArray(value))) {
    throw new Error('PrefixNode is a reference field. Pass a reference object, or null to clear it.');
  }
  const node = viewer.registry?.getNode(nodePath), target = env.docs.model;
  if (!node || !target) throw new Error('No document is open to write the scope edit into.');
  if (!node.userData.realvirtual?.[componentType]) throw new Error('The component is no longer available.');
  const prev = target.readField(nodePath, componentType, field);
  if (!args.reset && JSON.stringify(value) === JSON.stringify(prev)) return;
  if (args.reset && !target.unsetField) throw new Error('This document cannot reset a scope field.');
  const trigger = { kind: 'set-field' as const, nodePath, componentType, field: field as 'Global' | 'PrefixNode', prev, value, ...(args.reset ? { unset: true } : {}) };
  const computed = computeSignalRenameMoves(viewer, trigger);
  if (computed.blockers.length) throw new Error(computed.blockers.join(' '));
  if (!computed.moves.length) {
    if (args.reset) await target.unsetField!(nodePath, componentType, field, prev);
    else await target.setField(nodePath, componentType, field, value, prev);
    return;
  }
  if (target.document.transactionOpen) throw new Error('Change Global or the placement name in a separate step.');
  const head = JSON.stringify(target.document.historyHead());
  const plan = await coordinator.planBatch(trigger, target.document);
  if (viewer.registry?.getNode(nodePath) !== node || JSON.stringify(target.document.historyHead()) !== head
    || target.document.transactionOpen || JSON.stringify(target.readField(nodePath, componentType, field)) !== JSON.stringify(prev)) {
    throw new Error('The editing document changed while the scope edit was being planned.');
  }
  const result = await coordinator.renameBatch(plan);
  if (result.status !== 'committed') throw new Error(result.reason ?? `The scope rename was ${result.status}.`);
}

export async function redirectAssetSignalRename(
  asset: AssetDocument, viewer: SignalRenameViewerLike, path: string, name: string,
): Promise<RenameNodeResult | null> {
  const node = viewer.registry?.getNode(path);
  if (!node || node.name === name || !name.trim() || name.includes('/')) return null;
  const trigger = { kind: 'rename-node' as const, nodePath: path, prev: node.name, value: name };
  const computed = computeSignalRenameMoves(viewer, trigger);
  if (computed.blockers.length) throw new Error(computed.blockers.join(' '));
  if (!computed.moves.length) return null;
  if (asset.document.transactionOpen) throw new Error('Change Global or the placement name in a separate step.');
  const head = JSON.stringify(asset.document.historyHead());
  const base = asset.base;
  const check = () => {
    if (asset.isDisposed || asset.isBaseSwapping || asset.base !== base || viewer.registry?.getNode(path) !== node || node.name !== trigger.prev
      || JSON.stringify(asset.document.historyHead()) !== head || asset.document.transactionOpen) {
      throw new Error('The editing document changed while the scope rename was being planned.');
    }
  };
  const coordinator = getSignalRenameCoordinator(viewer, () => createDefaultSignalRenameEnvironment(viewer, {
    model: signalRenameDocTargetForAsset(viewer, asset), overlay: null,
  }));
  // Use the same environment as this coordinator; an existing wiring provider follows mode changes.
  const plan = await coordinator.planBatch(trigger, asset.document);
  check();
  const result = await coordinator.renameBatch(plan);
  if (result.status !== 'committed') throw new Error(result.reason ?? `The scope rename was ${result.status}.`);
  const newPath = viewer.registry?.getPathForNode(node);
  if (!newPath) throw new Error('The renamed node is no longer available.');
  const summary = result.triggerResult as RenameNodeResult | undefined;
  return { ...(summary ?? { referencesRewritten: 0, nameFieldsRewritten: 0, warnings: [] }), path: newPath };
}
