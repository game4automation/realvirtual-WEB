// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-guard — F8: a STRUCTURAL op never reaches into a reference
 * (plan-703 Phase 7, §2.3 / §2.4).
 *
 * ## Why this is a data-model rule, not a policy
 *
 * `AssetOverrides` is an RFC-7396 merge patch over component VALUES
 * (`rv-asset-reference.ts:78-92`): componentType → fieldName → value. It has no
 * vocabulary at all for "and also add a node here", "and delete that subtree",
 * "and reparent this one". So a structural edit inside a referenced subtree
 * cannot be *written down* — it would live only in the running scene and vanish
 * on the next save, or (worse) be saved into the CHILD file and appear in every
 * other instance. The plan's Entscheidungs-Log settles it outside the grill:
 * structural overrides do not exist, and §8's research (Unity, Godot, Figma,
 * Blender) is four independent confirmations that the alternative is a trap.
 *
 * Refusing at the op is therefore the honest place: earlier and the UI cannot
 * explain itself, later and the user has already made an edit that will be lost.
 *
 * ## What IS allowed, and where it lands
 *
 * `setField` / `unsetField` on the very same node are ACCEPTED. They are the
 * Override op class of §2.3, legal in every mode except `viewer` (decision 9),
 * and at the persistence step they route into `AssetOverrides.byAddress` of the
 * enclosing reference node — the routing `rv-scene-glb-bake.ts` already performs
 * (`makeRegistryBakeResolver` → `kind: 'referenced'`). {@link readOverride} and
 * {@link writeOverride} here are the live-tree half of the same addressing, which
 * is what the inspector's badge and its Revert read and write.
 *
 * ## `transformNode` is structural everywhere (plan-769 D11/F14)
 *
 * plan-444 gave the scene bake a vocabulary for a foreign node's transform
 * (`trsByNodeId`). plan-769 removed it: inside placed content only component
 * VALUES are overridable. A part move there is refused — here as a structural op,
 * in the scene bake as `nested-transform-refused` — and an old file's moves are
 * reported (`override-transforms-dropped`), never applied and never written again.
 *
 * Pure module: no Three.js beyond the `Object3D` type, no registry, no storage.
 */

import type { Object3D } from 'three';
import type { RvOp, RvOpKind } from './rv-unified-ops';
import {
  getAssetOverrides,
  overrideAddressInReference,
  overrideAddressOf,
  setAssetOverrides,
  type AssetOverrides,
  type ComponentPatch,
} from '../engine/rv-asset-reference';
import { outermostReference } from '../engine/rv-reference-scope';
import { identityIdOf } from '../engine/rv-decode-identity';
import { carriedRootAddressOf } from '../engine/rv-carried-root-keys';

// ─── Structural vs. value ───────────────────────────────────────────────

/**
 * The op kinds that change the SHAPE of the tree or a node's identity.
 *
 * `renameNode` is in the list and it is worth saying why: a rename changes the
 * path every sibling document resolves against, so it is structural even though
 * it moves no geometry. `setNodeVisible` is also in it — an authored visibility
 * flag is written into the node's extras in the child file, not into the
 * override patch, so hiding a part "in this instance only" is not expressible
 * either. `setNodeTag` likewise writes a node extra, not a component value;
 * it is refused in placed content even though it changes no tree or geometry.
 *
 * `setMaterial` is structural for the same reason: it rewrites the mesh's
 * material assignment in the file, and `AssetOverrides` patches components, not
 * materials.
 *
 * `transformNode` is here because a part move inside placed content has no
 * vocabulary (plan-769 D11/F14 — see the module doc).
 */
export const RV_STRUCTURAL_OP_KINDS: ReadonlySet<RvOpKind> = new Set<RvOpKind>([
  'addNode',
  'removeNode',
  'createNode',
  'placeReference',
  'deleteNode',
  'reparentNode',
  'renameNode',
  'addComponent',
  'removeComponent',
  'setNodeVisible',
  'setNodeTag',
  'setMaterial',
  'separateMesh',
  'mergeMesh',
  // plan-621: a geometry swap is mesh data, which an override cannot carry.
  'replaceNodeGeometry',
  // plan-641 Phase 3: a subtree copy adds nodes and meshes.
  'cloneNode',
  'importCad',
  'transformNode',
]);

/**
 * Ops that patch a component VALUE, which is exactly what an override can carry.
 *
 * Deliberately a closed list of two rather than "everything not structural":
 * a kind added later must be classified on purpose, and the default for an
 * unclassified kind is "refuse near a reference" (see {@link guardReferenceOp}),
 * which fails safe.
 */
export const RV_OVERRIDABLE_OP_KINDS: ReadonlySet<RvOpKind> = new Set<RvOpKind>([
  'setField',
  'unsetField',
]);

export function isStructuralOpKind(kind: RvOpKind): boolean {
  return RV_STRUCTURAL_OP_KINDS.has(kind);
}

/**
 * Every scene path an op targets.
 *
 * A composite reports the union of its children's, so a batch cannot smuggle a
 * structural edit past the guard behind one legal op.
 */
export function opTargetPaths(op: RvOp): string[] {
  switch (op.kind) {
    case 'composite':
      return op.ops.flatMap(opTargetPaths);
    case 'setMaterial':
      return [...op.nodePaths];
    case 'replaceNodeGeometry':
      return [op.nodePath, ...(op.sharedNodePaths ?? [])];
    case 'mergeMesh':
      return [op.rootPath, ...op.sourcePaths];
    case 'separateMesh':
      return [op.sourcePath];
    case 'cloneNode':
      return [op.sourcePath, op.nodePath];
    case 'importCad':
      return [op.rootPath];
    case 'reparentNode':
      return [op.nodePath, op.newParentPath, op.prevParentPath];
    default: {
      const path = (op as { nodePath?: unknown }).nodePath;
      return typeof path === 'string' ? [path] : [];
    }
  }
}

/** Creation targets may not exist yet. Only their destination supplies a parent anchor. */
export function creationAnchorPaths(op: RvOp): string[] {
  switch (op.kind) {
    case 'createNode':
    case 'placeReference':
    case 'cloneNode':
      return [op.nodePath.slice(0, Math.max(0, op.nodePath.lastIndexOf('/')))];
    case 'importCad':
      return [op.rootPath.slice(0, Math.max(0, op.rootPath.lastIndexOf('/')))];
    case 'addNode':
      return [op.spec.parentPath ?? ''];
    default:
      return [];
  }
}

// ─── The verdict ────────────────────────────────────────────────────────

export type ReferenceGuardVerdict =
  /** Nothing the op touches lies inside a reference — ordinary content edit. */
  | { ok: true; scope: 'own-content' }
  /** Inside a reference, and the op is one an override can express. */
  | { ok: true; scope: 'override'; referenceNode: Object3D; nodePath: string }
  | {
      ok: false;
      reason: 'structural-in-reference' | 'unclassified-in-reference';
      /** The reference the op would have reached into. */
      referenceNode: Object3D;
      nodePath: string;
      message: string;
    };

/** Core refusal vocabulary. Keep scene objects out of errors and command JSON. */
export class ReferenceGuardError extends Error {
  readonly code: Extract<ReferenceGuardVerdict, { ok: false }>['reason'];
  readonly nodePath: string;

  constructor(verdict: Extract<ReferenceGuardVerdict, { ok: false }>) {
    super(verdict.message);
    this.name = 'ReferenceGuardError';
    this.code = verdict.reason;
    this.nodePath = verdict.nodePath;
  }
}

/**
 * May `op` be applied?
 *
 * `locate` maps a scene path to `{ node, reference }`, where `reference` is the
 * outermost enclosing reference node or null. It is injected rather than taken
 * from a registry so this stays pure — and so the test can build the situation
 * out of three plain `Object3D`s.
 *
 * The FIRST refusal wins and is reported with its own path, because a composite
 * that half-applies is worse than one that does not apply at all.
 */
export function guardReferenceOp(
  op: RvOp,
  locate: (nodePath: string) => { reference: Object3D | null; node?: Object3D | null } | null,
): ReferenceGuardVerdict {
  // A composite is judged per child: its own kind says nothing about what it
  // carries, and its `kind` is in neither list.
  const children: RvOp[] = op.kind === 'composite' ? op.ops : [op];

  let override: { referenceNode: Object3D; nodePath: string } | null = null;

  for (const child of children) {
    if (child.kind === 'composite') {
      const verdict = guardReferenceOp(child, locate);
      if (!verdict.ok) return verdict;
      if (verdict.scope === 'override') override ??= verdict;
      continue;
    }
    const anchors: string[] = [];
    for (let path of creationAnchorPaths(child)) {
      // Planned parents in a composite are absent too: find the first existing
      // ancestor. An existing owned parent ends the search at the document boundary.
      while (path) {
        if (locate(path)) { anchors.push(path); break; }
        path = path.slice(0, Math.max(0, path.lastIndexOf('/')));
      }
    }
    for (const nodePath of [...opTargetPaths(child), ...anchors]) {
      const located = locate(nodePath);
      const reference = located?.reference ?? null;
      if (!reference) continue;
      // Thomas 10.12.2026: the placement root itself is host content.
      if (located?.node === reference && isPlacementRootEdit(child, nodePath)) continue;

      if (RV_OVERRIDABLE_OP_KINDS.has(child.kind)) {
        override ??= { referenceNode: reference, nodePath };
        continue;
      }
      const structural = isStructuralOpKind(child.kind);
      return {
        ok: false,
        reason: structural ? 'structural-in-reference' : 'unclassified-in-reference',
        referenceNode: reference,
        nodePath,
        message: structural
          ? `"${describeKind(child.kind)}" changes the structure of a referenced asset. `
            + 'Open that asset (double-click the reference) and change it there — the edit '
            + 'then applies to every instance.'
          : `"${describeKind(child.kind)}" cannot be expressed as an instance override.`,
      };
    }
  }

  return override
    ? { ok: true, scope: 'override', ...override }
    : { ok: true, scope: 'own-content' };
}

/**
 * Host-content edits of a placement ROOT (contract node-identity, clarification
 * Thomas 10.12.2026): renaming, deleting, moving or reparenting the outermost
 * reference node itself changes the file that holds it, not the referenced asset.
 * Only the node's own role counts — a reparent whose NEW PARENT is a placement
 * root still reaches into that placement and stays refused, as does everything
 * below the root.
 */
const PLACEMENT_ROOT_EDIT_KINDS: ReadonlySet<RvOpKind> = new Set<RvOpKind>([
  'renameNode', 'deleteNode', 'removeNode', 'transformNode', 'reparentNode',
]);

function isPlacementRootEdit(op: RvOp, nodePath: string): boolean {
  if (!PLACEMENT_ROOT_EDIT_KINDS.has(op.kind)) return false;
  return (op as { nodePath?: unknown }).nodePath === nodePath;
}

function describeKind(kind: RvOpKind): string {
  return kind.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

// ─── The override patch on a reference node ─────────────────────────────

/** Where an instance override for one node has to be written. */
export interface OverrideTarget {
  /** The reference node that OWNS the patch — always in the open file. */
  referenceNode: Object3D;
  /** The node's id WITHIN the asset that holds it. */
  nodeId: string;
  /**
   * plan-769 Phase 4b — its `AssetOverrides.byAddress` key on `referenceNode`:
   * `#<nodeId>` for a node of the referenced asset, `<b>#<nodeId>` for content of
   * its nested reference `b` (any depth, F13). Pass THIS to read/write/revert.
   */
  address: string;
}

/**
 * The reference node and node id an override for `node` belongs to, or null
 * when `node` is the open file's own content.
 *
 * **Outermost**, not nearest, and that is a correctness point rather than a
 * style one: the patch is stored ON the reference node, so it has to sit in a
 * file this document can write. Only the outermost reference does — an inner
 * one lives inside the referenced asset, and writing there would change every
 * instance instead of this one. It also keeps the badge honest with the
 * selection rule (§2.4.1), which resolves to the same node.
 */
export function overrideTargetOf(
  node: Object3D,
  boundary?: Object3D | null,
): OverrideTarget | null {
  const referenceNode = outermostReference(node, boundary);
  if (!referenceNode || referenceNode === node) return null;
  // plan-769: the node's IDENTITY — the authored id, else the decode seed (a Unity
  // asset has no authored ids; the seed is stable for the same file) — addressed
  // through the nested references between the two (4b: no longer refused).
  const nodeId = identityIdOf(node);
  const address = nodeId ? overrideAddressInReference(referenceNode, node, identityIdOf) : null;
  return nodeId && address ? { referenceNode, nodeId, address } : null;
}

/**
 * plan-2580: {@link overrideTargetOf} per component. A component carried onto the
 * placement root itself is placed content: stored in its own override layer at the
 * asset root's address, never as an own block that shadows it (node-identity 9).
 */
export function fieldOverrideTargetOf(
  node: Object3D,
  componentType: string,
  boundary?: Object3D | null,
): OverrideTarget | null {
  const target = overrideTargetOf(node, boundary);
  if (target) return target;
  const address = carriedRootAddressOf(node, componentType);
  if (!address || outermostReference(node, boundary) !== node) return null;
  return { referenceNode: node, nodeId: address.slice(1), address };
}

/** An override key: an address as given, a bare node id as `#<id>` (a node of the referenced asset). */
function overrideKey(key: string): string {
  return key.includes('#') ? key : overrideAddressOf(key);
}

/** The patch a reference node holds for one address (or bare node id), or null. */
export function readOverride(referenceNode: Object3D, key: string): ComponentPatch | null {
  return getAssetOverrides(referenceNode)?.byAddress?.[overrideKey(key)] ?? null;
}

/** Field names of `componentType` this reference node overrides for `nodeId`. */
export function overriddenFieldsOf(
  referenceNode: Object3D,
  nodeId: string,
  componentType: string,
): string[] {
  const patch = readOverride(referenceNode, nodeId)?.[componentType];
  return patch ? Object.keys(patch) : [];
}

/** One field of an override record: `has: false` = the record does not set it. */
export interface OverrideFieldState { has: boolean; value?: unknown }

/**
 * Write one field into `AssetOverrides.byAddress['#'+nodeId][componentType]`.
 *
 * `value === undefined` REMOVES the entry (a Revert); `value === null` writes a
 * literal null, which under RFC 7396 deletes the field in the referenced asset.
 * The two are different intents and must stay distinguishable — §5.4 names this
 * as the merge-patch limitation, and collapsing them here would be the first
 * place it bites.
 *
 * Empty containers are pruned on the way out so a revert leaves no husk behind:
 * an `AssetOverrides` with an empty patch would keep the badge lit at zero.
 *
 * The legacy `byPath` entries that did not resolve are carried through untouched
 * (an orphan is never silently dropped). This is a read-modify-write over the
 * WHOLE record, so a block this function does not know about is a block it deletes.
 *
 * Returns what the record held for this one field BEFORE the write (plan-774:
 * the editor's setField executor keeps it as the op's undo capture without a
 * second read of the record). Callers that do not need it ignore it.
 */
export function writeOverride(
  referenceNode: Object3D,
  nodeId: string,
  componentType: string,
  fieldName: string,
  value: unknown,
): OverrideFieldState {
  const current = getAssetOverrides(referenceNode);
  const key = overrideKey(nodeId);
  const byAddress: Record<string, ComponentPatch> = { ...(current?.byAddress ?? {}) };
  const patch: ComponentPatch = { ...(byAddress[key] ?? {}) };
  const fields: Record<string, unknown> = { ...(patch[componentType] ?? {}) };
  const before: OverrideFieldState = fieldName in fields
    ? { has: true, value: fields[fieldName] }
    : { has: false };

  if (value === undefined) delete fields[fieldName];
  else fields[fieldName] = value;

  if (Object.keys(fields).length === 0) delete patch[componentType];
  else patch[componentType] = fields;

  if (Object.keys(patch).length === 0) delete byAddress[key];
  else byAddress[key] = patch;

  const next: AssetOverrides = {
    byAddress,
    ...(current?.legacyByPath ? { legacyByPath: current.legacyByPath } : {}),
  };
  // `setAssetOverrides` removes the key entirely when nothing is left.
  setAssetOverrides(referenceNode, next);
  return before;
}

/** Drop every override this reference holds for one component of one node. */
export function revertComponentOverride(
  referenceNode: Object3D,
  nodeId: string,
  componentType: string,
): void {
  for (const field of overriddenFieldsOf(referenceNode, nodeId, componentType)) {
    writeOverride(referenceNode, nodeId, componentType, field, undefined);
  }
}
