// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Scene component admission and provenance from the effective immutable base. */
import type { Object3D } from 'three';
import type { RVViewer } from '../../rv-viewer';
import type { NodeRegistry } from '../../engine/rv-node-registry';
import type { RvBaseSwitchOp, RvOp, RvPrimitiveOp } from '../../ops/rv-unified-ops';
import type { RvDocumentMode } from '../../ops/rv-unified-executors';
import type { SceneBaseSwitch } from './scene-base-switch';
import { guardReferenceOp, ReferenceGuardError } from '../../ops/rv-reference-guard';
import { outermostReference } from '../../engine/rv-reference-scope';
import { getAssetReference } from '../../engine/rv-asset-reference';
import { refuseAddInPlacedContent, refuseComponentWithoutBakeLocation } from '../../engine/rv-placed-content';
import { identityIdOf } from '../../engine/rv-decode-identity';
import { seedNodeIdsForFile, type SeedGltfJson } from '../../engine/rv-node-id-seed.mjs';
import { structuralDerivedRefusal, StructuralDerivedLockedError } from '../../engine/rv-structural-derived';
import { parseGlbChunks } from '../../persistence/rv-glb-chunks';

interface SceneComponentGuardContext {
  viewer: Pick<RVViewer, 'registry' | 'currentModelRoot'>;
  registry: NodeRegistry | null | undefined;
  locate: (path: string) => Object3D | null;
  ops: readonly RvOp[];
  mode: RvDocumentMode;
  baseSwitch: Pick<SceneBaseSwitch, 'componentKeysOf'> | null;
  baseComponentKeys: SceneBaseComponentKeys | null;
}

/** Preserve reference and write-location checks before base-provenance checks. */
export function guardSceneComponentOp(op: RvOp, context: SceneComponentGuardContext): Error | null {
  const { viewer, registry, locate, ops, mode, baseSwitch, baseComponentKeys } = context;
  const pending: RvOp[] = [op];
  const plannedNodes = new Set<string>();
  let hasComponentRemoval = false;
  while (pending.length) {
    const child = pending.pop()!;
    if (child.kind === 'removeComponent') hasComponentRemoval = true;
    if (child.kind === 'addComponent' || child.kind === 'removeComponent') {
      const verdict = guardReferenceOp(child, path => {
        const registry = viewer.registry;
        const node = registry?.getNodeExact ? registry.getNodeExact(path) : locate(path);
        if (!node) return null;
        let reference = outermostReference(node, viewer.currentModelRoot);
        for (let parent: Object3D | null = node; parent; parent = parent.parent) {
          if (getAssetReference(parent)?.embedded !== true && registry?.isReferenceNode(parent)) reference = parent;
          if (parent === viewer.currentModelRoot) break;
        }
        return { reference };
      });
      if (!verdict.ok) return new ReferenceGuardError(verdict);
    }
    if (child.kind === 'composite') pending.push(...[...child.ops].reverse());
    else if (child.kind === 'addNode') {
      const refusal = refuseAddInPlacedContent(registry, child.spec.parentPath);
      if (refusal) return new Error(refusal);
      plannedNodes.add(child.nodePath);
    } else if (child.kind === 'setField' || child.kind === 'unsetField' || child.kind === 'addComponent') {
      // Refuse before the executor or op log can acquire an unwritable component.
      // The editor projection writes authored nodes without glTF indices.
      if (mode === 'scene' && !plannedNodes.has(child.nodePath)) {
        const refusal = refuseComponentWithoutBakeLocation(registry, child.nodePath);
        if (refusal) return new Error(refusal);
      }
    }
  }
  if (hasComponentRemoval && mode === 'scene') {
    const suffix = opsAfterBaseSwitch(ops);
    const marker = suffix === ops ? null : ops[ops.length - suffix.length - 1];
    const base = marker ? baseSwitch?.componentKeysOf(marker.id) ?? null : baseComponentKeys;
    const refusal = sceneComponentRemovalRefusal(op, suffix, base, registry);
    if (refusal) return refusal;
  }
  // plan-681 §2.2: what a structural rebuild derived (the PalletYard at another
  // size) is transient and never saved — an authoring op on it, or a
  // structural op on an ancestor carrying it, is refused BEFORE it applies
  // (`structural-derived-locked`). Undo / redo of such an entry likewise.
  const refusal = structuralDerivedRefusal(op, locate);
  return refusal ? new StructuralDerivedLockedError(refusal) : null;
}

/**
 * True for an op that switches the base: a top-level `integrateReference`
 * (plan-2492) or `editorReturn` (plan-2624, the return from a bound editor).
 */
export function isBaseSwitchOp(op: RvOp | null | undefined): op is RvBaseSwitchOp {
  return op?.kind === 'integrateReference' || op?.kind === 'editorReturn';
}

/**
 * The ops a bake applies: everything AFTER the last base-switch marker (the whole
 * log when it holds none). What lies before is already in the marker's bytes.
 */
export function opsAfterBaseSwitch(ops: ReadonlyArray<RvOp>): ReadonlyArray<RvOp> {
  for (let i = ops.length - 1; i >= 0; i--) if (isBaseSwitchOp(ops[i])) return ops.slice(i + 1);
  return ops;
}

/** Removing a base block has no representation in the scene merge patch. */
export class SceneBaseComponentError extends Error {
  readonly code = 'base-component-removal';
  constructor(readonly nodePath: string, readonly componentType: string) {
    super('A component from the base GLB cannot be removed in a scene.');
    this.name = 'SceneBaseComponentError';
  }
}

// Derived solely from immutable bake-source bytes; never serialized or inferred
// from a mutated live block. Identity uses the same seed as loading Unity files.
export type SceneBaseComponentKeys = ReadonlyMap<string, ReadonlySet<string>>;
const baseComponentKeys = new WeakMap<ArrayBuffer, SceneBaseComponentKeys>();
export function componentsInBase(bytes: ArrayBuffer): SceneBaseComponentKeys {
  const cached = baseComponentKeys.get(bytes);
  if (cached) return cached;
  const json = parseGlbChunks(bytes).json as SeedGltfJson;
  const ids = seedNodeIdsForFile(json);
  const keys = new Map<string, ReadonlySet<string>>();
  json.nodes?.forEach((node, index) => {
    const id = ids.ids[index];
    if (id) keys.set(id, new Set(Object.keys(node?.extras?.realvirtual ?? {})));
  });
  keys.set(ids.rootId, new Set(Object.keys(json.scenes?.[json.scene ?? 0]?.extras?.realvirtual ?? {})));
  baseComponentKeys.set(bytes, keys);
  return keys;
}

/** Check the entire composite before execution, against the effective base and
 * its ordered log suffix. A same-name addition never replaces base provenance. */
export function sceneComponentRemovalRefusal(
  op: RvOp, priorOps: readonly RvOp[], base: SceneBaseComponentKeys | null,
  registry: NodeRegistry | null | undefined,
): Error | null {
  const leaves = (ops: readonly RvOp[]): RvPrimitiveOp[] => ops.flatMap(child =>
    child.kind === 'composite' ? leaves(child.ops) : [child]);
  const pending = leaves([op]);
  if (!pending.some(child => child.kind === 'removeComponent') || !registry) return null;
  // true = base, false = log. Start with the source file's keys, then replay
  // membership only; a value replacement does not change an existing origin.
  const origins = new Map<string, Map<string, boolean>>();
  const at = (path: string): Map<string, boolean> => {
    let types = origins.get(path);
    if (!types) {
      const node = registry.getNodeExact(path), id = node && identityIdOf(node);
      types = new Map([...(id ? base?.get(id) ?? [] : [])].map(type => [type, true]));
      origins.set(path, types);
    }
    return types;
  };
  const record = (child: RvPrimitiveOp) => {
    if (child.kind === 'addComponent') {
      const types = at(child.nodePath);
      if (!types.has(child.componentType)) types.set(child.componentType, false);
    } else if (child.kind === 'removeComponent') {
      const types = at(child.nodePath);
      if (types.get(child.componentType) !== true) types.delete(child.componentType);
    } else if (child.kind === 'addNode') {
      const types = at(child.nodePath);
      for (const type of Object.keys(child.spec.components ?? {})) if (!types.has(type)) types.set(type, false);
    } else if (child.kind === 'removeNode') {
      for (const path of origins.keys()) if (path === child.nodePath || path.startsWith(`${child.nodePath}/`)) origins.delete(path);
    }
  };
  leaves(priorOps).forEach(record);
  for (const child of pending) {
    if (child.kind === 'removeComponent') {
      if (at(child.nodePath).get(child.componentType) === true)
        return new SceneBaseComponentError(child.nodePath, child.componentType);
      // Unknown source membership must not hide an explicit log origin. With
      // a known source, a same-name addition above never overrides its keys.
      if (base === null && at(child.nodePath).get(child.componentType) !== false)
        return new Error('The scene base is unavailable; component removal cannot be verified.');
    }
    record(child);
  }
  return null;
}

