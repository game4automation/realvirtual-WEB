// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Save-time reference inventory and cycles, including nested socket overrides. */
import { RV_ASSET_OVERRIDES_KEY, RV_ASSET_REFERENCE_KEY } from '../../engine/rv-asset-reference';
import type { WrittenGlbReference } from '../../project/rv-asset-identity';
import type { BakeOptions } from './rv-scene-glb-bake';

export interface GltfNode {
  name?: string;
  children?: number[];
  extras?: Record<string, unknown>;
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The file being saved would reference itself.
 *
 * Composition detects a cycle on LOAD and refuses the whole model. Detecting the
 * same thing on SAVE is what keeps an unloadable file from being produced in the
 * first place (F10) — the load-side check would otherwise be the user's first
 * notice, one session too late.
 */
export class SaveReferenceCycleError extends Error {
  constructor(public readonly trail: string[]) {
    super(`Reference cycle on save: ${trail.join(' → ')}`);
    this.name = 'SaveReferenceCycleError';
  }
}

// ─── Save-time cycle check (F10) ────────────────────────────────────────

interface JsonReference {
  index: number;
  assetId: string;
  path: string;
  /** Virtual node chain inside this node's overrides; [] is the authored node. */
  occurrence: string[];
}

/**
 * References written by every document save, including component patches at any
 * override depth. This is inventory/cycle checking only, not SHA/bounds stamping.
 * Empty and embedded values do not introduce an external document dependency.
 */
function collectJsonReferences(
  json: Record<string, unknown>,
): JsonReference[] {
  const nodes = (json.nodes as GltfNode[] | undefined) ?? [];
  const out: JsonReference[] = [];
  const collect = (bag: Record<string, unknown>, index: number, occurrence: string[]): void => {
    const ref = bag[RV_ASSET_REFERENCE_KEY];
    if (isPlainObject(ref) && ref.embedded !== true) {
      const assetId = typeof ref.assetId === 'string' ? ref.assetId : '';
      const path = typeof ref.path === 'string' ? ref.path : '';
      if (assetId || path) out.push({ index, assetId, path, occurrence });
    }
    const overrides = bag[RV_ASSET_OVERRIDES_KEY];
    if (!isPlainObject(overrides) || !isPlainObject(overrides.byAddress)) return;
    for (const [address, patch] of Object.entries(overrides.byAddress)) {
      if (!isPlainObject(patch)) continue;
      // #socket and socket#child describe siblings/descendants in the referenced
      // file, not physical glTF children. Keep that ancestry for cycle checking.
      collect(patch, index, [...occurrence, ...address.split(/[\/#]/).filter(Boolean)]);
    }
  };
  nodes.forEach((node, index) => {
    const rv = node.extras?.realvirtual;
    if (isPlainObject(rv)) collect(rv, index, []);
  });
  return out;
}

/**
 * The same list, in the shape the identity mint takes (plan-703 §2.5).
 *
 * A thin projection rather than a second traversal: "which references are in
 * these bytes" must have exactly one answer, or the cycle check and the mint
 * could disagree about what was written.
 */
export function writtenReferencesOf(json: Record<string, unknown>): WrittenGlbReference[] {
  return collectJsonReferences(json).map(({ assetId, path }) => ({ assetId, path }));
}

/**
 * Refuse a file that would reference itself, directly or through its own tree.
 *
 * Only the part that is decidable WITHOUT fetching: a reference back to this
 * file, and a reference nested under another reference to the same asset within
 * this one file. The full transitive check needs the referenced bytes and is
 * where composition's `ReferenceCycleError` takes over on load.
 */
export function assertNoSaveCycle(json: Record<string, unknown>, self: BakeOptions['self']): void {
  const references = collectJsonReferences(json);
  if (references.length === 0) return;

  const selfKeys = new Set<string>();
  if (self?.assetId) selfKeys.add(`id:${self.assetId}`);
  if (self?.path) selfKeys.add(`url:${self.path}`);

  const keyOf = (ref: { assetId: string; path: string }): string =>
    ref.assetId ? `id:${ref.assetId}` : `url:${ref.path}`;

  const label = self?.assetId || self?.path || '<this file>';
  for (const ref of references) {
    if (selfKeys.has(keyOf(ref))) {
      throw new SaveReferenceCycleError([label, ref.assetId || ref.path || '<unnamed>']);
    }
  }

  // Nested references to the same asset inside this one file: walk the node
  // graph and carry the ancestor set down. Cheap, and it catches the shape a
  // "wrap the selection into a reference" action can produce by accident.
  const nodes = (json.nodes as GltfNode[] | undefined) ?? [];
  const byIndex = new Map<number, JsonReference[]>();
  for (const ref of references) {
    const bucket = byIndex.get(ref.index) ?? [];
    bucket.push(ref);
    byIndex.set(ref.index, bucket);
  }
  const seenOnPath = new Set<string>();
  const trail: string[] = [label];
  const visit = (index: number, depth: number): void => {
    if (depth > 512) return; // malformed graph; composition refuses it on load
    const node = nodes[index];
    if (!node) return;
    const local = byIndex.get(index) ?? [];
    // Each override branch has its own ancestry. Two sockets using the same
    // tool are siblings, so they must never be mistaken for a cycle.
    for (const ref of local) {
      if (ref.occurrence.length === 0) continue; // ordinary nodes keep the existing linear walk below
      const ancestors = local.filter(candidate => candidate.occurrence.length < ref.occurrence.length
        && candidate.occurrence.every((id, i) => id === ref.occurrence[i]))
        .sort((a, b) => a.occurrence.length - b.occurrence.length);
      const keys = new Set(seenOnPath);
      const names = [...trail];
      for (const entry of [...ancestors, ref]) {
        const key = keyOf(entry);
        const name = entry.assetId || entry.path;
        if (keys.has(key)) throw new SaveReferenceCycleError([...names, name]);
        keys.add(key);
        names.push(name);
      }
    }
    const ref = local.find(entry => entry.occurrence.length === 0);
    let pushed: string | null = null;
    if (ref) {
      const key = keyOf(ref);
      const name = ref.assetId || ref.path || '<unnamed>';
      if (seenOnPath.has(key)) throw new SaveReferenceCycleError([...trail, name]);
      seenOnPath.add(key);
      trail.push(name);
      pushed = key;
    }
    for (const child of node.children ?? []) visit(child, depth + 1);
    if (pushed) {
      seenOnPath.delete(pushed);
      trail.pop();
    }
  };

  const sceneIndex = (json.scene as number | undefined) ?? 0;
  const scenes = json.scenes as Array<{ nodes?: number[] }> | undefined;
  const roots = scenes?.[sceneIndex]?.nodes ?? nodes.map((_, i) => i);
  for (const root of roots) visit(root, 0);
}

