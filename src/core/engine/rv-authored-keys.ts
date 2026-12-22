// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-authored-keys — the runtime `userData` keys that carry what a node was
 * AUTHORED as, next to what the loader made of it (plan-769 Phase 1).
 *
 * One module, no imports: the parse (`rv-glb-parse.ts`, which drags the
 * GLTFLoader in), the bake pipeline, composition and the decode identity all
 * need the same spellings, and three private copies of `'_rvOrigName'` were how
 * they drifted before.
 *
 * Every key starts with `_`: `sanitizeUserDataForExport` strips exactly those
 * on save, so none of them ever reaches a written file. `Object3D.copy` /
 * `cloneLogicNode` JSON-copy `userData`, so all of them travel with every clone
 * and placement instance.
 */

/**
 * A node's RAW glTF name when the loader had to rename it (genuine `_N` dedup,
 * plan-734) — written by `detectRenamedNodes`, read by `collectRenamedNodes`.
 */
export const RV_ORIG_NAME_KEY = '_rvOrigName';

/**
 * The NodeId SEEDED for a node that arrived without one (plan-769 F2/D3):
 * `UUIDv5(rv namespace, canonical authored path)`, stamped by
 * `rv-decode-identity.ts` at every decode. Runtime only — Phase 1 persists no
 * id (F17); the Phase-3 writer promotes it to `realvirtual.NodeId` on save. A
 * node with an authored `realvirtual.NodeId` never carries this key (its file
 * id wins), and a value that leaked into a file through a writer without the
 * sanitizer is overwritten at the next decode.
 */
export const RV_SEEDED_NODE_ID_KEY = '_rvNodeId';

/**
 * `true` on every node that was AUTHORED inside an `AssetReference` subtree —
 * the reference node's descendants, embedded references included (plan-2327
 * §2.6, post-impl review B1). Stamped by `stampAssetReferenceProvenance` in the
 * recipe's `prepare`, BEFORE any pre-bake hook runs: the `Kinematic` hook may
 * re-parent such a node out of the reference subtree, after which the runtime
 * hierarchy no longer tells foreign content from the main document. The stamp
 * is a plain boolean, travels with `attach()`, onto the baked template node
 * (userData by reference) and with every clone; it is no bake claim
 * (bake-picking rule 5) and `sanitizeUserDataForExport` strips it on save.
 */
export const RV_IN_ASSET_REFERENCE_KEY = '_rvInAssetReference';

/**
 * True on a reference node whose content is disabled for this occurrence.
 * Runtime only: written by PlacementInstancer, never into realvirtual extras;
 * sanitizeUserDataForExport strips the underscore-prefixed key on every save.
 * Material-flow discovery must skip the retained reference node as well.
 */
export const RV_PLACEMENT_DISABLED_KEY = '_rvPlacementDisabled';
