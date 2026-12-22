// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2405 Phase 3: lazy parameter admission and structural transaction body. */
import type { Object3D } from 'three';
import { placementSwitchRefusal } from '../engine/rv-placement-enabled';
import type { PlacementInstancer, DeferredPlacementEntry } from '../engine/rv-placement-instancer';
import { parseNodeAddress } from '../engine/rv-node-id';
import type { NodeRegistry } from '../engine/rv-node-registry';
import { registerParamApply } from '../engine/rv-component-registry';
import { rebindPlacementConsumers } from './rv-param-placement-refs';
import { rebindSignalTargets, refreshPlacementObservers } from './rv-placement-observers';
import { assertPlacementReferences } from './rv-param-placement-check';
import { RV_PLACEMENT_DISABLED_KEY } from '../engine/rv-authored-keys';
import {
  registerParamFields, registerParamRebuild, registerParamValidator, type FieldOp, type ParamRebuildContext,
} from './rv-param-field';
import type { ParamApplyViewer } from './rv-param-apply';

export type PlacementApplyHost = Pick<PlacementInstancer, 'setEnabledAssignments' | 'placementEntries'
  | 'enabledOf' | 'disablePlacement' | 'enablePlacement' | 'instanceOf' | 'isPlacementRegistered'>;
type Assignment = ReadonlyMap<string, boolean | undefined>;
const committed = new WeakMap<PlacementApplyHost, { documentLoadId: string; assignment: Assignment }>();

export function isPlacementEnabledOp(op: { component: string; field: string }): boolean {
  return op.component === 'AssetReference' && op.field === 'enabled';
}

function occurrenceOf(address: string): string {
  const { occurrence, nodeId } = parseNodeAddress(address);
  return occurrence ? `${occurrence}/${nodeId}` : nodeId;
}

function placementsOf(viewer: ParamApplyViewer): PlacementApplyHost {
  const p = viewer.placements;
  if (!p?.placementEntries || !p.setEnabledAssignments || !p.enabledOf || !p.disablePlacement
    || !p.enablePlacement || !p.instanceOf || !p.isPlacementRegistered) {
    throw new Error('placement-switch-unavailable');
  }
  return p as PlacementApplyHost;
}

/**
 * Installed by the apply service BEFORE any rebuild handler runs. Explicit undefined
 * means remove the previous layer and read the occurrence's base + outer override.
 * Neither this context nor its precedence layer is written into a node's extras.
 */
export function beginPlacementApply(viewer: ParamApplyViewer, ops: readonly FieldOp[], documentLoadId: string): {
  rollback(): void; commit(): void;
} | null {
  const switches = ops.filter(isPlacementEnabledOp);
  if (!switches.length) return null;
  for (const op of switches) {
    const { occurrence, nodeId } = parseNodeAddress(op.address);
    const node = viewer.registry?.getNodeByAddress(nodeId, occurrence);
    const refusal = node && placementSwitchRefusal(node);
    if (refusal) throw new Error(refusal);
  }
  const placements = placementsOf(viewer);
  const last = committed.get(placements);
  const previous = new Map(last?.documentLoadId === documentLoadId ? last.assignment : undefined);
  const target = new Map<string, boolean | undefined>();
  for (const op of switches) target.set(occurrenceOf(op.address), op.op === 'unset' ? undefined : op.value as boolean);
  placements.setEnabledAssignments(target);
  return {
    rollback: () => { placements.setEnabledAssignments(previous); },
    commit: () => { committed.set(placements, { documentLoadId, assignment: target }); },
  };
}

const depth = (e: DeferredPlacementEntry): number => e.occurrence.split('/').length;
const below = (value: string, root: string): boolean => value === root || value.startsWith(root + '/');

/** Inspect the complete target under the lock, then put the previous assignment
 * back. An unchanged occurrence is an outside holder, not a recreated consumer. */
export function precheckPlacementApply(viewer: ParamApplyViewer, ops: readonly FieldOp[], documentLoadId: string): void {
  if (!ops.some(isPlacementEnabledOp)) return;
  const assignment = beginPlacementApply(viewer, ops, documentLoadId);
  try { checkChangingPlacementReferences(viewer, ops); }
  finally { assignment?.rollback(); }
}

function checkChangingPlacementReferences(viewer: ParamApplyViewer, ops: readonly FieldOp[]): void {
  const registry = viewer.registry as NodeRegistry | null;
  if (!registry) throw new Error('placement-switch-unavailable');
  const placements = placementsOf(viewer);
  const roots = ops.filter(isPlacementEnabledOp).map(op => occurrenceOf(op.address));
  const changing = placements.placementEntries().filter(e => {
    if (!roots.some(root => below(e.occurrence, root))) return false;
    const built = !!placements.instanceOf(e.node);
    return placements.enabledOf(e) ? !built : built || e.node.userData[RV_PLACEMENT_DISABLED_KEY] !== true;
  });
  assertPlacementReferences(registry, changing.map(e => registry.getAddressForNode(e.node)!).filter(Boolean));
}

/** Same body in both directions: OFF first, ON outside-in, then verify and rebind. */
export async function rebuildPlacements(ops: readonly FieldOp[], ctx: ParamRebuildContext): Promise<void> {
  const viewer = ctx.viewer;
  if (!viewer) throw new Error('placement-switch-unavailable');
  const placements = placementsOf(viewer);
  const registry = viewer.registry as NodeRegistry | null;
  if (!registry) throw new Error('placement-switch-unavailable');
  const roots = ops.filter(isPlacementEnabledOp).map(op => occurrenceOf(op.address));
  const affected = (e: DeferredPlacementEntry): boolean => roots.some(root => below(e.occurrence, root));
  const entries = (): DeferredPlacementEntry[] => placements.placementEntries().filter(affected);
  const check = (): void => { if (ctx.signal.aborted) throw new Error('document-changed'); };
  // Reject embedded provenance before the first teardown, including a newly resolvable target.
  const checkSwitchable = (): void => {
    if (ctx.rollingBack) return;
    for (const op of ops) {
      const { occurrence, nodeId } = parseNodeAddress(op.address);
      const node = registry.getNodeByAddress(nodeId, occurrence);
      const refusal = node && placementSwitchRefusal(node);
      if (refusal) throw new Error(refusal);
    }
  };
  checkSwitchable();
  checkChangingPlacementReferences(viewer, ops);
  const recreated = new Set<Object3D>();
  // Capture the scope before teardown; detached descendants disappear from the recipe table.
  const switchedRoots = entries().map(e => e.node);
  try {
    for (const e of entries().sort((a, b) => depth(b) - depth(a))) {
      check();
      if (!placements.enabledOf(e)) for (const root of await placements.disablePlacement(e)) recreated.add(root);
    }
    // A parent build discovers children synchronously. Re-read recipes at every level;
    // their enabled gates already see the COMPLETE target, so OFF children never build.
    const visited = new Set<Object3D>();
    while (true) {
      const pending = entries().filter(e => placements.enabledOf(e) && !visited.has(e.node));
      if (!pending.length) break;
      const level = Math.min(...pending.map(depth));
      for (const e of pending.filter(e => depth(e) === level)) {
        check(); visited.add(e.node);
        for (const root of await placements.enablePlacement(e)) recreated.add(root);
      }
      await ctx.awaitPlacements(); check();
      checkSwitchable();
    }
    await ctx.awaitPlacements(); check();
    for (const e of entries()) {
      if (!placements.enabledOf(e)) continue;
      if (!placements.instanceOf(e.node) || !placements.isPlacementRegistered(e.node)
        || registry.rootOfOccurrence(e.occurrence) !== e.node) {
        throw new Error(`placement-build-failed: '${e.occurrence}' was not materialised and registered`);
      }
    }
  } finally {
    // Also park surviving consumers after a partial failure; rollback repeats this body
    // and binds them to the restored instances before the transaction's one reset.
    if (!ctx.signal.aborted && recreated.size) {
      rebindPlacementConsumers(registry, [...switchedRoots, ...recreated]);
      if (viewer.signalBindingManager) rebindSignalTargets(viewer.signalBindingManager);
      refreshPlacementObservers(viewer as import('../rv-viewer').RVViewer);
    }
  }
}

// This module is reached only through the lazy apply service. No boot registration.
registerParamApply('AssetReference', 'rebuild');
registerParamFields('AssetReference', ['enabled']);
registerParamRebuild('AssetReference', rebuildPlacements);
registerParamValidator('AssetReference', (candidate, _address, ops): Record<string, string> =>
  candidate.embedded === true && ops?.some(isPlacementEnabledOp)
    ? { enabled: 'placement-embedded-not-switchable' } : {});
