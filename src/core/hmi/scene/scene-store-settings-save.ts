// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Only the explicit settings-save action needs these refusals, names and writer.
import type { MaterialisedEdits } from './rv-scene-edits';
export { writeSettingsIntoModel } from './rv-scene-settings-into-model';

/**
 * Name the edits that cannot be represented as node extras.
 *
 * Only `setField` / `unsetField` / `setCode` reach `overlay`. Everything else
 * would need new `nodes[]` entries, `children[]` splicing, or merging a second
 * GLB's buffers into the BIN chunk — which is precisely the byte-identity this
 * feature exists to preserve. Refusing with a list beats writing a file that
 * looks complete and silently is not.
 */
export function describeStructuralEdits(edits: MaterialisedEdits): string[] {
  const out: string[] = [];
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  if (edits.placements.length) out.push(n(edits.placements.length, 'planner placement', 'planner placements'));
  if (edits.addedNodes.length) out.push(n(edits.addedNodes.length, 'added node', 'added nodes'));
  const removed = edits.removedNodes?.length ?? 0;
  if (removed) out.push(n(removed, 'removed node', 'removed nodes'));
  if (edits.nodeTransforms.length) out.push(n(edits.nodeTransforms.length, 'moved node', 'moved nodes'));
  // plan-769 Phase 7: moves / removals of placements the file already holds.
  const movedPlacements = edits.baselinePlacementTransforms?.size ?? 0;
  if (movedPlacements) out.push(n(movedPlacements, 'moved placement', 'moved placements'));
  const removedPlacements = edits.removedPlacementIds?.length ?? 0;
  if (removedPlacements) out.push(n(removedPlacements, 'removed placement', 'removed placements'));
  if (edits.connections.length) out.push(n(edits.connections.length, 'connection', 'connections'));
  if (edits.connectionTypes.length) out.push(n(edits.connectionTypes.length, 'connection type', 'connection types'));
  // plan-2492: an integrated reference adds a whole subtree with geometry.
  const integrated = edits.integratedReferences?.length ?? 0;
  if (integrated) out.push(n(integrated, 'integrated reference', 'integrated references'));
  return out;
}

/** Scene name → a safe GLB file stem. Mirrors the asset editor's rule. */
export function sanitizeModelFileName(name: string): string {
  const stem = name.trim().replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, '_').replace(/\.glb$/i, '');
  return stem || 'Untitled';
}

/**
 * Append `_1`, `_2`, … until the name is free in the project's `models/`.
 *
 * Reads the project store's SNAPSHOT rather than asking the backend for a
 * listing of its own (plan-744 §8): a bake would otherwise pay for a full
 * directory walk to answer a filename question about a folder the store has
 * already enumerated. A snapshot that is momentarily behind can only produce a
 * `_1` suffix nobody needed, which is what the loop is for.
 */
export function uniqueModelFileName(documents: readonly { path?: unknown }[], fileName: string): string {
  const taken = new Set(
    documents
      .map(d => (typeof d.path === 'string' ? d.path : ''))
      .filter(p => /^models\//i.test(p))
      .map(p => (p.split('/').pop() ?? '').toLowerCase()),
  );
  if (!taken.has(fileName.toLowerCase())) return fileName;

  const stem = fileName.replace(/\.glb$/i, '');
  for (let i = 1; ; i++) {
    const candidate = `${stem}_${i}.glb`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}
