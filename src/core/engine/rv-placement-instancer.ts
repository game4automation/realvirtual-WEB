// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { withSocketRegistration } from './rv-socket-content';
import { forEachComponentRef } from './rv-component-registry';
import { referenceBakeTargetOf, type IncomingReferenceClaim } from './rv-bake-survival';
import { bumpModelEditEpoch } from './rv-model-edit-epoch';
/**
 * rv-placement-instancer.ts — THE primitive that turns a placed reference
 * (asset key + transform + overrides + id/label) into an instance in the scene
 * graph (plan-753 structure hardening, 2026-09-17).
 *
 * Before this module the layout planner had one code path per entry — live
 * drop, snap drop, duplicate/paste, draft swap, restore/undo, reload — each
 * with its own key derivation and its own order of instantiate → pivot →
 * overrides → shadow flags → render mode. They agreed only because two tests
 * compared them, and two defects grew at exactly that seam on 2026-09-17
 * (reload over the in-place bake; reload without the uber material).
 *
 * Contract: **Placement = {@link PlacementInstancer.resolveBaked} +
 * {@link PlacementInstancer.materialize}; nobody else calls
 * `BakeRegistry.instantiate()`.**
 *
 * Ownership: the VIEWER owns exactly one instancer (`viewer.placements`), so a
 * viewer without the planner plugin loads a layout document as shared
 * instances too ({@link PlacementInstancer.materializeDeferred}). The planner
 * keeps what is planner: store / op log, selection, snap workflow, ghost and
 * draft UI, the hierarchy panel — it hooks in through
 * {@link DeferredPlacementHooks}.
 *
 * Lifecycle (plan-753 F11, unchanged): the bake cache is DOCUMENT-scoped.
 * Instances release first, then the cache retires its assets — a retired asset
 * with live instances is disposed by the last `release()`.
 *
 * plan-757 Phase 2 — **a reference is a placement, always** (F8): the recipe
 * leaves every reference node in a template as an EMPTY survivor and
 * `instantiate()` clones the whole template, so every fresh instance carries
 * its nested reference nodes. The LAST step of {@link PlacementInstancer.materialize}
 * scans them and queues each as a placement of its own through the same
 * {@link PlacementInstancer.materializeDeferred} — synchronously, so the
 * scene-ready contract never sees an empty queue between an outer instance and
 * its nested ones, and on EVERY entry (live drop, duplicate, draft swap,
 * reload, perf matrix), because the scan is part of the one order, not of one
 * caller. Guards: cycle (`sourceOf` key already on the chain), depth
 * (`MAX_REFERENCE_DEPTH`), a per-load placement cap. A nested root is CONTENT
 * of its parent placement — it carries `_layoutNestedOf`, never a planner
 * record's `_layoutId` ({@link recordRootOf}).
 */

import {
  AfterCarryOverrides, collectNestedReferences, isParametricReferenceNode, MAX_PARAMETRIC_DEPTH, qualifierFieldsOf, templateReferenceNodesOf,
} from './rv-placement-reference-scan';
export {
  collectNestedReferences, isParametricReferenceNode, MAX_PARAMETRIC_DEPTH, RV_ASSET_SOCKET_KEY, walkReferenceNodes, walkSocketNodes,
} from './rv-placement-reference-scan';
import { addPatchTypes, collectComponentTypes } from './rv-component-types';
import { Group } from 'three';
import { byteOriginOf, carryByteOrigin } from './rv-script-trust';
import type { Object3D } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ModelCache, resolvedCacheKey, type BakeStats, type ModelCacheUberOptions } from './rv-model-cache';
import { BakeRegistry, type InstanceOverrideLayer, type PlacementInstance } from './rv-bake-registry';
import type { BakedAsset } from './rv-bake-chunk';
import type { SignatureState } from '../persistence/rv-sig-verify';
import { pivotWithDriveHomeStamps } from './rv-placement-pivot';
import { applyShadowFlags } from './rv-mesh-classifier';
import {
  assetReferenceIdentityKey,
  clearDeferredPlacement,
  getAssetOverrides,
  getAssetReference,
  getDeferredPlacement,
  getPlacementMeta,
  markDeferredPlacement,
  RV_AUTHORED_LAYOUT_OBJECT_KEY,
  RV_LAYOUT_OBJECT_STAMP_KEY,
  type AssetOverrides,
  type NestedOverride,
  type OrphanReason,
} from './rv-asset-reference';
import { childOccurrence } from './rv-node-id';
import { PlacementEnabled, PLACEMENT_PENDING_KEY, placementSwitchRefusal, type RoutedOverride } from './rv-placement-enabled';
import { PlacementRouting } from './rv-placement-routing';
import { clearPlacementPlaceholders } from './rv-missing-reference-placeholder';
export { placementSwitchRefusal } from './rv-placement-enabled';
import { isMissingReferencePlaceholder } from './rv-missing-reference-placeholder';
import { NodeRegistry } from './rv-node-registry';
import { clearProblem, clearOverrideOrphanedProblemsAt, reportProblem } from '../hmi/problems-store';
import { isAssetSocket, socketCounterSnap, socketCounterSnapRefusal } from './rv-asset-socket';
import { identityIdOf, stripIdentity } from './rv-decode-identity';
import { parametricRequestsOf } from './rv-parametric-component';
import { gltfLoader as sharedGltfLoader } from './rv-glb-parse';
import {
  isProjectDocumentId,
  rebaseLocalLibraryUrl,
} from '../library/rv-placement-source';
import {
  findQualifiedOrigin,
  isQualifiedRef,
  isStrictDocumentRef,
  LIBRARY_PROJECTS_PROVIDER_ID,
  qualifiedSourceState,
  resolveDocumentRef,
  resolveDocumentRefSettled,
  type DocumentScope,
} from '../library/library-origin';
import { listLibrarySources, subscribeLibrarySources } from '../library/library-source-registry';
import { addressesPath, strictKeyOf, effectiveRefOf, sourceOfHit, contentScopeOf, placedContentScope, unresolvedReason, assetKeyOf } from './rv-placement-source-keys';
export { scopeOfAssetKey } from './rv-placement-source-keys';
import type { ArmedReferenceSource, ExclusiveReferenceSource } from './rv-reference-source';
export type { ExclusiveReferenceSource } from './rv-reference-source';
import { whenInitWorkSettled } from './rv-init-work';

// ─── Types ──────────────────────────────────────────────────────────────

// plan-2410: preparation state is internal, outside the public placements object.
const socketPreparations = new WeakMap<PlacementInstancer, Set<Object3D>>();
export function isSocketSwapPreparing(instancer: PlacementInstancer): boolean {
  return (socketPreparations.get(instancer)?.size ?? 0) > 0;
}

/**
 * What a placement points at. Structurally a subset of the planner's
 * `PlacedComponent` and derivable from a catalog entry
 * (`{ catalogId: entry.id, glbUrl: entry.glbUrl }`).
 */
export interface PlacementRef {
  /** Catalog / asset id. A `project:` id resolves through the library registry. */
  catalogId: string;
  /** The stable GLB url of a classic placement ('' for a project document). */
  glbUrl?: string;
  /** A pre-resolved fetch url that wins over {@link glbUrl} — the planner's
   *  catalog / cloud fallback for a saved `blob:` url that died with its session. */
  url?: string;
  /**
   * The reference's qualifier (plan-778 F4). `providerId: 'library-projects'`
   * + `sourceId` = a STRICT reference into one library project: resolved in
   * that source only, checked BEFORE any url / path, never through the host's
   * fallback. Any other pair (a pre-778 `global` + catalog URL) is a legacy
   * hint for the legacy search (`findLegacyOrigin`, via `resolveDocumentRef`).
   */
  providerId?: string;
  sourceId?: string;
}

/** The cache key + transport of a {@link PlacementRef}. */
export interface PlacementSource {
  key: string;
  /** Registry transport; absent for a url-keyed asset (the key IS the url). */
  resolve?: () => Promise<{ url: string; revokeUrl?(): void; bytes?: () => ArrayBuffer }>;
}

/** Identity + per-occurrence state of one placement — see {@link PlacementInstancer.materialize}. */
export interface MaterializeSpec {
  /** Transient geometry only: no identity, runtime registration or authored-change epoch. */
  synthetic?: boolean;
  id: string;
  label: string;
  catalogId: string;
  /** Saved `AssetOverrides` (`byAddress`, plan-769; component values only). Applied after the pivot. */
  overrides?: AssetOverrides | null;
  /** Floor-centre pivot of the instantiated content. Default true; false for
   *  multi-part CAD assemblies that keep their functional origin (plan-238). */
  pivot?: boolean;
  /**
   * plan-757 Phase 2 — the nesting context of THIS placement, absent for a
   * document-level or live entry (chain = the document key, depth 0):
   * the asset keys from the outermost placement down to the asset the
   * reference node sits in, the nesting depth and the weakest signature state
   * on that chain (F7). The nested scan at the end of `materialize` extends
   * them by this instance's own asset.
   */
  chain?: readonly string[];
  depth?: number;
  chainState?: SignatureState;
  /** Occurrence chain of this placement (default: `id`). */
  occurrence?: string;
  /**
   * plan-650 Phase 5b: parametric nesting level of THIS placement (1 = a
   * family placement whose overrides carry family values, +1 per nested child
   * family) - bounded by {@link MAX_PARAMETRIC_DEPTH}. Absent = 0.
   */
  paramDepth?: number;
  /** plan-650 Phase 5b: id of the outermost placement - the key of the aggregated child budget. */
  paramRoot?: string;
  /**
   * The parent placement's id when THIS root is a nested reference node inside
   * a placed asset (F5). Such a root is content of its parent: it gets
   * `_layoutObject` + `_layoutNestedOf`, never a planner record's `_layoutId`.
   */
  nestedOf?: string;
  /** plan-780 2.1: scope of this placement's nested references; absent = {@link scopeOfAssetKey}. */
  scope?: DocumentScope;
}

/** One deferred placement root of a loaded layout document. */
export interface DeferredPlacementEntry {
  node: Object3D;
  ref: PlacementRef;
  id: string;
  label: string;
  /** The occurrence chain composition assigned — the missing-reference problem id. */
  occurrence: string;
  /**
   * plan-757 Phase 2 (F8/F13): the asset keys from the outermost placement down
   * to the asset THIS reference node sits in. Absent for a document-level
   * reference (the instancer seeds it with the document's own key, so a
   * reference back to the document is a cycle). The cycle guard of nested
   * materialisation; spelled in {@link PlacementInstancer.sourceOf} keys.
   */
  chain?: readonly string[];
  /** Nesting depth — 0 for a document-level reference, +1 per level. */
  depth?: number;
  /**
   * Weakest signature verdict on the chain above this reference (F7): ABSENT
   * for a document-level reference (no chain), else folded from every
   * containing asset's own `signatureState`.
   */
  chainState?: SignatureState;
  /**
   * Floor-centre pivot of the instantiated content. Absent = true (a
   * document-level entry is always a planner placement today). A nested
   * reference carries `getPlacementMeta(node) !== null`: a planner placement
   * is pivoted, a hand-authored CAD sub-assembly keeps its child transforms —
   * the same rule `compose()` applies when it grafts.
   */
  pivot?: boolean;
  /** The parent placement's id for a NESTED reference (F5); absent at the document level. */
  nestedOf?: string;
  /**
   * plan-650 Phase 5b: parametric nesting level of THIS placement (1 = a
   * family placement whose overrides carry family values, +1 per nested child
   * family) - bounded by {@link MAX_PARAMETRIC_DEPTH}. Absent = 0.
   */
  paramDepth?: number;
  /** plan-650 Phase 5b: id of the outermost placement - the key of the aggregated child budget. */
  paramRoot?: string;
  /**
   * plan-780 R2: project of the document this reference is written in, captured at
   * queue time (contract documents-projects 4). Absent / null = the open project.
   */
  scope?: DocumentScope;
}

/** Why a nested reference was NOT queued as a placement (per node). */
export type NestedRefusalReason = 'cycle' | 'depth' | 'parametric-cycle' | 'parametric-depth' | 'parametric-budget';

/** plan-650 Phase 5b: most nested child-family placements below ONE outermost placement. */
export const MAX_PARAMETRIC_TREE_PLACEMENTS = 256;
/** plan-650 Phase 5b: most baked vertices of all child-family placements below ONE outermost placement. */
export const MAX_PARAMETRIC_TREE_VERTICES = 2_000_000;

/** One nested reference the instancer refused — reported, never dropped silently. */
export interface NestedReferenceRefusal {
  reason: NestedRefusalReason;
  /** The reference node (empty; the host draws the hole). */
  node: Object3D;
  label: string;
  /** The reference itself — for the placeholder label / bounds. */
  ref: PlacementRef;
  /** `sourceOf(ref).key` of the refused reference. */
  assetKey: string;
  /** Asset keys outer → inner, the parent asset included. */
  chain: readonly string[];
  /** Depth the refused reference would have had. */
  depth: number;
}

/**
 * The per-load placement cap was hit (F9) — ONE aggregated report per load,
 * re-issued (same load, growing numbers) whenever another nested scan runs
 * into it. The refused nodes stay empty, without a placeholder.
 */
export interface PlacementCapInfo {
  cap: number;
  /** Nested references refused by the cap so far in this load. */
  refused: number;
  /** The first {@link PLACEMENT_CAP_REPORTED_NODES} refused reference nodes. */
  nodes: readonly Object3D[];
}

/** How many refused nodes a cap report names. */
export const PLACEMENT_CAP_REPORTED_NODES = 5;

/**
 * Default hard cap on placements queued per load — the N × M guard (an asset
 * with 20 nested references placed 100× is 2 100 placements). Counted against
 * the load's `total`; only NESTED queueing stops at it, the document's own
 * references are what the user authored and always queue. Overridable per
 * instancer ({@link PlacementInstancerDeps.maxPlacementsPerLoad},
 * {@link PlacementInstancer.maxPlacementsPerLoad}).
 */
export const MAX_PLACEMENTS_PER_LOAD = 5000;

/**
 * The narrow hook a host uses to take part in deferred materialisation. The
 * planner passes its own (store, id maps, snap ports, bindings); without hooks
 * the instancer's defaults run (see {@link PlacementInstancerDeps}).
 */
export interface DeferredPlacementHooks {
  /** Propagated to nested preview instances; never register them with the host. */
  synthetic?: boolean;
  /** Fetch url for a classic placement whose saved url may be dead. Return
   *  null/undefined to fall back to the record's own `glbUrl`. */
  resolveUrl?(entry: DeferredPlacementEntry): Promise<string | null | undefined>;
  /** Is the root still part of the live document? Default: deps.isLive. */
  isLive?(node: Object3D): boolean;
  /** Register the materialised instance (runtime + host bookkeeping). */
  register?(entry: DeferredPlacementEntry, instance: PlacementInstance): void;
  /** The asset could not be loaded — draw the hole, report the problem. */
  missing?(entry: DeferredPlacementEntry, error: unknown): void;
  /**
   * plan-778 Decision D / F8, the other direction: the library source of a
   * QUALIFIED placement went away (detached, error, permission lost) while its
   * instance stands. Undo what `register` did to the runtime (components,
   * drives, behaviours, snap ports …) and release the instance, but KEEP the
   * reference node — the instancer draws the placeholder right after
   * (`missing`) and brings the content back when the source answers again.
   */
  lost?(entry: DeferredPlacementEntry, instance: PlacementInstance): void;
  /** Overrides when the root carries none (a live placement's values sit in the host record; plan-778). */
  overridesOf?(entry: DeferredPlacementEntry): AssetOverrides | null | undefined;
}

/** How the instancer reaches its host — injected, the engine must not know `RVViewer`. */
export interface PlacementInstancerDeps extends ModelCacheUberOptions {
  /** The registry placements are instances of (the viewer's). */
  bakeRegistry: () => BakeRegistry;
  /** Match a subtree to the active render mode (toon swap + recompile). */
  applyRenderMode?: (root: Object3D) => void;
  /** GLTF loader of the model cache. Default: the engine's shared loader. */
  loader?: GLTFLoader;
  /** Default liveness test of a deferred root (viewer: under `currentModel`). */
  isLive?: (node: Object3D) => boolean;
  /** Default registration of a deferred root when no hook registers it. */
  registerDefault?: (entry: DeferredPlacementEntry, instance: PlacementInstance) => void;
  /** Default missing-asset handling when no hook handles it. */
  missingDefault?: (entry: DeferredPlacementEntry, error: unknown) => void;
  /** Default {@link DeferredPlacementHooks.lost} when no hook handles it. */
  lostDefault?: (entry: DeferredPlacementEntry, instance: PlacementInstance) => void;
  /** Full host teardown retaining the reference node, also for a failed placement. */
  unmaterializeDefault?: (entry: DeferredPlacementEntry) => void;
  /** Switch teardown replaces all root components; disabled roots are initialized from document extras. */
  resetDefault?: (entry: DeferredPlacementEntry, enabled: boolean, current: () => boolean) => void | Promise<void>;
  /**
   * The placements of a load settled — called exactly once per sealed load
   * ({@link PlacementInstancer.sealLoad}), also with zero references, and with
   * `aborted: true` when the document changed first. The viewer turns it into
   * its `placements-materialized` event.
   */
  onSettled?: (info: PlacementsSettledInfo) => void;
  /** `state` flipped — the viewer's busy indicator / DevTools line. */
  onStateChanged?: (state: PlacementsState) => void;
  /**
   * A reference node inside a materialised instance was NOT queued (cycle,
   * depth). The viewer draws the hole and files a Problems entry; the engine
   * does not know the problems store.
   */
  onNestedRefused?: (refusal: NestedReferenceRefusal) => void;
  /** The per-load placement cap was hit — ONE aggregated report per load (F9). */
  onCapReached?: (info: PlacementCapInfo) => void;
  /**
   * The host's `register` hook (or `registerDefault`) threw for a materialised
   * instance (F11). The instance stays in the scene and its nested references
   * were queued regardless; the viewer files a Problems entry.
   */
  onRegisterFailed?: (entry: DeferredPlacementEntry, error: unknown) => void;
  /** Initial value of {@link PlacementInstancer.maxPlacementsPerLoad}. */
  maxPlacementsPerLoad?: number;
  /**
   * Last-resort source of a reference {@link PlacementInstancer.sourceOf}
   * cannot place — no url, no registry origin (plan-757 Phase 2b): the host
   * resolves it the way `compose()` would have (library sources, the open
   * project's manifest, the resolved path) and hands back a url the cache can
   * decode, or `null` = missing. Keyed by the reference's bare identity.
   */
  resolveReference?: (ref: PlacementRef) => Promise<{ url: string; revokeUrl?(): void } | null>;
  /**
   * plan-778 F8: a placeholder placement is about to be re-resolved because its
   * library source became ready — the placeholder child is already removed;
   * the host clears what else it attached (the missing-reference problem).
   */
  onReresolve?: (entry: DeferredPlacementEntry) => void;
}

/** `materializing` while at least one deferred placement waits for / runs its bake. */
export type PlacementsState = 'idle' | 'materializing';

/** Counters of the current document's deferred placements (`web_status`, MCP open verbs). */
export interface PlacementsProgress {
  state: PlacementsState;
  /** Deferred references queued since the last document change. */
  total: number;
  /** Instantiated into the scene graph. */
  materialized: number;
  /** Still queued / baking. */
  pending: number;
  /** Settled WITHOUT an instance — asset not loadable (placeholder) or root gone. */
  missing: number;
}

/** Payload of the viewer's `placements-materialized` event. */
export interface PlacementsSettledInfo {
  /** The document changed (or was cleared) before the queue drained. */
  aborted: boolean;
  total: number;
  materialized: number;
  missing: number;
}

// ─── Markers ────────────────────────────────────────────────────────────

/** Marker + `LayoutObject` stamp of a placement root — one definition (F2). */
export function stampPlacementMarkers(root: Object3D, id: string, label: string, catalogId: string, locked = false): void {
  root.userData._layoutObject = true;
  root.userData._layoutId = id;
  delete root.userData._layoutNestedOf;
  delete root.userData[PLACEMENT_PENDING_KEY];
  // plan-774 review fix E2: the PURE stamp, so the editor's save can tell a
  // runtime-only field from one the user changed (`dropRuntimePlacementStamps`).
  root.userData[RV_LAYOUT_OBJECT_STAMP_KEY] = { Label: label, CatalogId: catalogId, Locked: locked };
  if (root.userData.realvirtual && typeof root.userData.realvirtual === 'object') {
    (root.userData.realvirtual as Record<string, unknown>).LayoutObject = { Label: label, CatalogId: catalogId, Locked: locked };
  } else {
    root.userData.realvirtual = { LayoutObject: { Label: label, CatalogId: catalogId, Locked: locked } };
  }
}

/**
 * plan-774 review fix E2: a reference node whose FILE authored a `LayoutObject`
 * (recorded by the loader as `_rvAuthoredLayoutObject` before any stamp) keeps
 * it — every authored field wins (`Locked`, `Visible`, its own `Label` /
 * `CatalogId`, …); the stamp only adds the runtime fields the file did not
 * write. Without a record (a live drop, a nested root) the stamp stands as is.
 */
function mergeAuthoredLayoutObject(root: Object3D): void {
  const authored = root.userData[RV_AUTHORED_LAYOUT_OBJECT_KEY];
  if (!authored || typeof authored !== 'object') return;
  const rv = root.userData.realvirtual as Record<string, unknown> | undefined;
  const stamp = rv?.LayoutObject as Record<string, unknown> | undefined;
  if (!rv || !stamp || typeof stamp !== 'object') return;
  const merged: Record<string, unknown> = JSON.parse(JSON.stringify(authored));
  for (const [key, value] of Object.entries(stamp)) if (!(key in merged)) merged[key] = value;
  rv.LayoutObject = merged;
}

/**
 * Markers of a NESTED placement root (plan-757 Phase 2, F5): a reference node
 * inside a placed asset that became a placement of its own. It is CONTENT of
 * the parent placement, not a record of the planner's store — so it carries
 * `_layoutObject` (every node of a placement does) and `_layoutNestedOf` (the
 * parent placement's id), and never `_layoutId` or a `LayoutObject` stamp:
 * every planner tool that reads `_layoutId` as "the record" walks past it to
 * the record root ({@link recordRootOf}), every runtime rule that asks "is
 * this a placement root?" ({@link isPlacementRoot}) sees it.
 */
export function stampNestedPlacementMarkers(root: Object3D, parentId: string, id?: string): void {
  root.userData._layoutObject = true;
  root.userData._layoutNestedOf = parentId;
  delete root.userData[PLACEMENT_PENDING_KEY];
  // The occurrence-chain id (`<parent id>/<reference NodeId>`), STABLE across
  // reloads — what per-object services (placed behaviors) key a nested root by
  // instead of the uuid (plan-757 Phase 2b, F18). Never a record id.
  if (id) root.userData._layoutNestedId = id;
  else delete root.userData._layoutNestedId;
  delete root.userData._layoutId;
}

/** The stable id of a nested placement root (`_layoutNestedId`), or null. */
export function nestedPlacementIdOf(node: Object3D): string | null {
  const id = node.userData?._layoutNestedId;
  return typeof id === 'string' && id ? id : null;
}

/** True when `node` is the root of a nested placement (a reference node inside a placed asset). */
export function isNestedPlacementRoot(node: Object3D): boolean {
  return typeof node.userData?._layoutNestedOf === 'string';
}

/**
 * INNERMOST reading: true for a planner record's root (`_layoutId`) AND for a
 * nested placement root (`_layoutNestedOf`). What the runtime asks when it
 * needs "the placement this node's content belongs to" — spawn parents, pick.
 */
export function isPlacementRoot(node: Object3D): boolean {
  const ud = node.userData;
  return typeof ud?._layoutId === 'string' || typeof ud?._layoutNestedOf === 'string';
}

/**
 * RECORD reading (F5): the outermost ancestor of `node` (self included) that
 * carries a planner record — a string `_layoutId`. A nested placement root has
 * none, so a node deep inside nested content resolves to the top-level
 * placement the planner's store knows: selection, snap alignment, save routing,
 * the hierarchy panel and removal all act on THAT. Null outside any placement.
 */
export function recordRootOf(node: Object3D): Object3D | null {
  let found: Object3D | null = null;
  for (let cur: Object3D | null = node; cur; cur = cur.parent) {
    if (typeof cur.userData?._layoutId === 'string') found = cur;
  }
  return found;
}

// ─── Deferred discovery ─────────────────────────────────────────────────

/**
 * The deferred placement roots under `root`, in document order (marks untouched).
 * `scope` (plan-780 R2) is captured on every entry.
 */
export function collectDeferredPlacements(root: Object3D, scope: DocumentScope = null): DeferredPlacementEntry[] {
  const out: DeferredPlacementEntry[] = [];
  const walk = (node: Object3D): void => {
    const mark = getDeferredPlacement(node);
    if (mark) {
      const reference = getAssetReference(node);
      // plan-757 Phase 2b: a hand-authored document reference has no NodeId of
      // its own (compose derives one only when the file's sha256 is known) —
      // the occurrence chain compose assigned is its id then. Without EITHER
      // the node is a reference nobody can address; it stays empty.
      // plan-769 F12: the node's IDENTITY (authored NodeId or decode seed) first.
      const id = identityIdOf(node) ?? mark.occurrence;
      if (id) {
        out.push({
          node,
          id,
          label: node.name,
          occurrence: mark.occurrence || id,
          // The path resolved against the CONTAINING file where the mark carries
          // it (a relative `path` of a deferred document reference), else as written.
          // plan-778 F4: a qualified reference never carries a url — a stored
          // `path` beside a qualifier is ignored, it must not win over the library.
          ref: isQualifiedRef(reference)
            ? { catalogId: reference!.assetId, glbUrl: '', ...qualifierFieldsOf(reference) }
            : {
                catalogId: reference?.assetId || getPlacementMeta(node)?.catalogId || '',
                glbUrl: mark.resolvedPath || reference?.path || '',
                ...qualifierFieldsOf(reference),
              },
          // The pivot rule of the reference node (spike S2 finding 3): a planner
          // placement is floor-centre pivoted, a hand-authored CAD sub-assembly
          // keeps its child transforms — what `compose()` applies when it grafts.
          pivot: getPlacementMeta(node) !== null,
          scope,
        });
      }
      return; // never descend into a placement
    }
    for (const child of node.children) walk(child);
  };
  walk(root);
  return out;
}

/** What the nested scan needs to know about the PARENT asset of the references it finds. */
export interface NestedScanContext {
  /** Effective occurrence switch, evaluated before any cycle, depth or budget verdict. */
  enabledOf?: (entry: DeferredPlacementEntry) => boolean;
  /** The parent asset's cache key (`BakedAsset.assetId`) — appended to the chain. */
  parentKey: string;
  /** The parent asset's url (`BakedAsset.url`) — the base of a relative `path` (F3). */
  parentUrl: string;
  /** The parent asset's own signature state — folded into the nested chain state (F7). */
  parentState: SignatureState;
  /** ONE key derivation for the cycle guard (F13), {@link scope} bound in. */
  keyOf: (ref: PlacementRef) => string;
  /** plan-780 2.1: scope of the parent's content; nested unqualified refs resolve there (D2). */
  scope?: DocumentScope;
  /**
   * The reference nodes of the instance, when the caller already knows them
   * (F14: the instancer memoises the template's reference nodes per asset and
   * maps them through `instance.nodeOf`). Default: walk the instance.
   */
  nodes?: readonly Object3D[];
}

/** The parent placement, as the nested scan sees it. */
export type NestedScanParent = Pick<DeferredPlacementEntry, 'node' | 'id' | 'occurrence' | 'chain' | 'depth' | 'chainState' | 'paramDepth' | 'paramRoot'>;


/** The override set of a {@link NestedOverride}'s remainder. */
function remainderOverrides(n: NestedOverride): AssetOverrides {
  return n.address !== undefined
    ? { byAddress: { [n.address]: n.patch } }
    : { byAddress: {}, legacyByPath: { [n.path ?? '']: n.patch } };
}

function occurrenceBelow(base: string, segments: readonly string[]): string {
  let occ = base;
  for (const seg of segments) occ = childOccurrence(occ, seg);
  return occ;
}

// ─── Instancer ──────────────────────────────────────────────────────────

/** Route stored addresses by exact occurrence identity before the target file is baked. */
function occurrenceReferenceClaims(target: Object3D, occurrence: string): IncomingReferenceClaim[] {
  let root = target;
  while (root.parent) root = root.parent;
  const claims = new Map<string, IncomingReferenceClaim>();
  const walk = (node: Object3D, scope: string): void => {
    const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
    for (const [component, config] of Object.entries(rv ?? {})) {
      if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
      forEachComponentRef(config as Record<string, unknown>, (field, ref) => {
        // Only the newly supported struct-list references claim across files.
        // Existing top-level references keep their baked-away target verdict.
        if (!/\[\d+\]\./.test(field)) return;
        if (typeof ref.address !== 'string') return;
        const hash = ref.address.lastIndexOf('#');
        if (hash < 0) return;
        const relative = ref.address.slice(0, hash);
        const addressedOccurrence = relative ? (scope ? scope + '/' + relative : relative) : scope;
        if (addressedOccurrence !== occurrence) return;
        const address = ref.address.slice(hash);
        const role = referenceBakeTargetOf(component, field);
        claims.set(address + ':' + role, { address, role });
      }, component);
    }
    const mark = getDeferredPlacement(node);
    const childScope = mark?.occurrence ?? (isPlacementRoot(node)
      ? (nestedPlacementIdOf(node) ?? node.userData._layoutId as string) : scope);
    for (const child of node.children) walk(child, childScope);
  };
  walk(root, '');
  return [...claims.values()].sort((a, b) => (a.address + a.role).localeCompare(b.address + b.role));
}

export class PlacementInstancer {
  readonly _deps: PlacementInstancerDeps;
  private readonly _switch: PlacementEnabled;
  private readonly _routing: PlacementRouting;
  private _cache: ModelCache | null = null;
  /** Bumped on every document change: orphaned materialisations write nothing. */
  private _generation = 0;
  private _documentAbort = new AbortController();
  /** Deferred placements whose asset is still loading / baking, by placement id. */
  readonly _materializing = new Map<string, Promise<void>>();
  /**
   * Tail of the per-asset materialisation queue. Deferred placements are
   * materialised ONE ASSET AT A TIME: every occurrence of an asset starts
   * together (all but the first join its in-flight bake), the next asset's
   * decode + bake begins only when the previous asset has fully staged.
   * Running every bake at once put two masters' staging on the main thread in
   * the same window — a 3 s long task for a conveyor that stages in 60 ms.
   */
  private _queue: Promise<void> = Promise.resolve();
  private _idleWaiters: Array<() => void> = [];
  /** A load was sealed and its settle notification is still owed. */
  private _loadOpen = false;
  _total = 0;
  _materialized = 0;
  private _lastState: PlacementsState = 'idle';
  /** Roots the DEFAULT registration owns (no planner) — released on document change. */
  private readonly _ownedRoots = new Set<Object3D>();
  private _borrowedCache = false;
  /**
   * The document's own asset key (F13) — the first link of every chain, so an
   * asset that references the document it is placed in is a cycle. Set by the
   * viewer per load; cleared with the document.
   */
  private _documentKey: string | null = null;
  /** plan-2812: the exclusive reference source armed for one open (`rv-reference-source.ts`). */
  /**
   * plan-2812; plan-2810 A1: an EXPIRED binding (another open began) stays here while its
   * scene still stands — it answers nothing, no later job asks a resolver — until the clear.
   */
  _refSource: ArmedReferenceSource | null = null;
  /**
   * plan-774 F6: state of the kept-baked window. `open` = the last clear kept
   * the bakes and the next settle retires the unclaimed ones; `held` = a
   * descend keeps them past that settle; `none` = nothing kept.
   */
  private _keptWindow: 'none' | 'open' | 'held' = 'none';
  /** Per-load cap bookkeeping (F9) — one aggregated report, re-issued as it grows. */
  _capRefused = 0;
  readonly _capNodes: Object3D[] = [];
  /**
   * plan-769 Phase 4b (F13): overrides outer placements route into nested
   * occurrences, by TARGET occurrence — applied with the target's own record when
   * it materialises (`applyOverrideLayers`: the outer file wins), at once when it
   * is already live. Flushed with a reason on missing / cap / refusal, cleared with
   * the document; what is left once nothing is pending is an orphan (`missing`).
   */
  readonly _routed = new Map<string, RoutedOverride[]>();
  /** Live instance per occurrence — where a routed override lands at once. */
  readonly _instanceByOcc = new Map<string, PlacementInstance>();
  /** Place-phase context, including live drops, for a later content reconciliation. */
  readonly _materializations = new WeakMap<PlacementInstance, { spec: MaterializeSpec; hooks?: DeferredPlacementHooks }>();
  /** Includes failed placements: their placeholders and source watches need teardown too. */
  readonly _deferredEntries = new Map<Object3D, DeferredPlacementEntry>();
  private readonly _socketReferences = new WeakMap<Object3D, string>();
  /** plan-650 Phase 5b: aggregated child-family budget per outermost placement id. */
  private readonly _paramTree = new Map<string, { placements: number; vertices: number }>();
  /** plan-650 Phase 5b: child-family placements per outermost placement ({@link MAX_PARAMETRIC_TREE_PLACEMENTS}). */
  maxParametricTreePlacements = MAX_PARAMETRIC_TREE_PLACEMENTS;
  /** plan-650 Phase 5b: baked vertices of all child families per outermost placement ({@link MAX_PARAMETRIC_TREE_VERTICES}). */
  maxParametricTreeVertices = MAX_PARAMETRIC_TREE_VERTICES;
  /**
   * plan-778 F8: deferred placements that fell into their placeholder, by id,
   * with the key of the registry answer at that moment. Re-queued when it changes.
   */
  readonly _unresolved = new Map<string, {
    entry: DeferredPlacementEntry;
    hooks: DeferredPlacementHooks | undefined;
    generation: number;
    source: string | null;
  }>();
  private _unsubSources: (() => void) | null = null;
  /**
   * plan-778 Decision D: placements with a QUALIFIED reference that stand as
   * live instances, by id — materialised through the deferred path, or handed
   * in by the host for a live drop ({@link watchQualified}). When the library
   * source they name stops answering (detached, error, permission lost) they
   * fall back into their placeholder without a reload; the unresolved list
   * above brings them back. `counted` = part of the load's progress counters
   * (deferred); a live drop joins them only when it turns into a placeholder.
   */
  readonly _liveQualified = new Map<string, {
    entry: DeferredPlacementEntry;
    hooks: DeferredPlacementHooks | undefined;
    generation: number;
    instance: PlacementInstance;
    counted: boolean;
  }>();
  private _unsubLive: (() => void) | null = null;
  /** plan-2580: carried components of override entries aimed at a nested root wait for that root's carry. */
  readonly _afterCarry = new AfterCarryOverrides((root) => { const i = this.instanceOf(root); return !!i && !i.released && i.root === root; });
  /**
   * Hard cap on placements queued per load (F9) — see {@link MAX_PLACEMENTS_PER_LOAD}.
   * Settable: the viewer option `createViewerPlacementInstancer(viewer, { maxPlacementsPerLoad })`
   * and a test both go through here, never through the deps.
   */
  maxPlacementsPerLoad: number;

  constructor(deps: PlacementInstancerDeps) {
    this._deps = deps;
    this.maxPlacementsPerLoad = deps.maxPlacementsPerLoad ?? MAX_PLACEMENTS_PER_LOAD;
    this._switch = new PlacementEnabled(this);
    this._routing = new PlacementRouting(this, entry => this._switch.enabledOf(entry));
  }

  // ── Cache access ────────────────────────────────────────────────────

  /** The document-scoped decode + bake cache. Created on first use. */
  get modelCache(): ModelCache {
    return (this._cache ??= new ModelCache(this._deps.loader ?? sharedGltfLoader, {
      documentOpenId: this._deps.documentOpenId,
      uber: this._deps.uber,
      isWebGPU: this._deps.isWebGPU,
      pickPort: this._deps.pickPort,
      prepareMaster: this._deps.prepareMaster,
      ensureComponentTypes: this._deps.ensureComponentTypes,
      canRunParametricGenerator: this._deps.canRunParametricGenerator,
    }));
  }

  /** Replace the cache — test / embedder seam (in-memory decode). The previous
   *  cache is disposed; call before anything was placed. */
  setModelCache(cache: ModelCache): void {
    if (this._cache && this._cache !== cache && !this._borrowedCache) this._cache.dispose();
    this._cache = cache;
  }

  get bakeRegistry(): BakeRegistry { return this._deps.bakeRegistry(); }

  /** Live bake statistics (`web_status`, DevTools). */
  getBakeStats(): BakeStats & { placements: ReturnType<BakeRegistry['stats']> } {
    return { ...this.modelCache.getBakeStats(), placements: this.bakeRegistry.stats() };
  }

  // ── Key derivation — the ONE place ──────────────────────────────────

  /**
   * Cache key + transport of a reference, or null when it has no source:
   *  - a `project:` reference → `resolvedCacheKey(provider, source, catalogId)`;
   *  - a classic reference → `url || glbUrl`, a bundled library path re-rooted
   *    onto this deploy's BASE_URL (`rebaseLocalLibraryUrl`);
   *  - no url at all → the registry, by id (a registry entry has no `glbUrl`).
   * A live drop, a duplicate and a reloaded occurrence of one asset therefore
   * share ONE bake in the document's cache — and the nesting chain's cycle
   * guard spells its keys the same way (F13).
   */
  sourceOf(ref: PlacementRef, scope: DocumentScope): PlacementSource | null {
    const armed = this._armed;
    if (armed) return this._fromSource(armed, ref, scope); // plan-2812: nothing else is asked
    if (this._refSource) return null; // A1: expired, never the ordinary resolver
    const catalogId = ref.catalogId ?? '';
    // plan-778 F4 / plan-780 R1: a strict reference is checked before the url
    // branch; only its ONE library answers, nothing else stands in.
    if (isStrictDocumentRef(ref, scope)) {
      const r = resolveDocumentRef(ref, scope);
      return 'hit' in r ? sourceOfHit(r.hit) : null;
    }
    const isProject = isProjectDocumentId(catalogId);
    if (!isProject) {
      const raw = (ref.url || ref.glbUrl || '').trim();
      // An UNANCHORED relative path (no scheme, no leading `/`) is what
      // `resolveReferenceUrl` leaves behind under an opaque base — a document
      // opened from a project (`rvproject:`) or from bytes (`blob:`). Fetched
      // as is it resolves against the page root and 404s, and the asset id
      // never gets its turn. With an id and a host resolver it goes through
      // `_fallbackSource` instead: library, open project's manifest, then path.
      const key = raw ? (rebaseLocalLibraryUrl(raw) ?? raw) : '';
      const unanchored = !!key && !/^[a-z][a-z0-9+.-]*:/i.test(key) && !key.startsWith('/');
      if (key && !(unanchored && catalogId && this._deps.resolveReference)) return { key };
    }
    // The ONE resolver (plan-780 R1/R3).
    const r = resolveDocumentRef(ref, scope);
    return 'hit' in r ? sourceOfHit(r.hit) : null;
  }

  /**
   * The chain key of a reference: its source key, else its bare identity (F13).
   * A strict reference keys by (library, document) even while its library is
   * not ready — two libraries' equal document ids are two assets (plan-778).
   */
  keyOf(ref: PlacementRef, scope: DocumentScope): string {
    return this.sourceOf(ref, scope)?.key ?? (isStrictDocumentRef(ref, scope) ? strictKeyOf(ref, scope) : assetKeyOf(ref));
  }

  /** plan-2812: arm (null: disarm) the exclusive reference source for the CURRENT open. */
  setReferenceSource(source: ExclusiveReferenceSource | null): void { this._refSource = source ? { source, openId: this._deps.documentOpenId?.() } : null; }
  get referenceSource(): ExclusiveReferenceSource | null { return this._armed?.source ?? null; }
  /** The armed source of the CURRENT open (one armed for an earlier open is dropped); a job's capture is live while it is that one. */
  get _armed(): ArmedReferenceSource | null { return this._refLive(this._refSource) ? this._refSource : null; }
  _refLive(a: ArmedReferenceSource | null): boolean { return !a || (a === this._refSource && (a.openId === undefined || a.openId === this._deps.documentOpenId?.())); }
  /** Key + in-memory transport of `ref` written in `scope`; null = missing (node-identity 4), never a fallback. */
  private _fromSource({ source: s }: ArmedReferenceSource, ref: PlacementRef, scope: DocumentScope): PlacementSource | null {
    const from = s.documentOfScope(scope), to = from === null ? null : s.lookup(ref, from);
    return to === null ? null : { key: s.keyFor(to), resolve: async () => ({ url: s.urlFor(to), bytes: () => s.bytes(to) }) };
  }

  /**
   * The document's own asset key — the first link of every nesting chain
   * (F13). The viewer sets it per load from the document url; a document
   * loaded from bytes without a url has none (`null` = no seed).
   */
  setDocumentKey(key: string | null): void {
    this._documentKey = key;
  }

  get documentKey(): string | null { return this._documentKey; }

  /** Project of the file that owns a reference node, excluding the nested
   * content materialized ON that node. Socket values resolve in this scope. */
  referenceScopeOf(node: Object3D): DocumentScope {
    for (let parent = node.parent; parent; parent = parent.parent) {
      const instance = this.bakeRegistry.instanceOf(parent);
      if (!instance) continue;
      const spec = this._materializations.get(instance)?.spec;
      return spec?.scope ?? contentScopeOf(instance.baked.assetId, null);
    }
    return null;
  }

  /**
   * The shared `BakedAsset` of a reference (plan-753 F1): decodes + bakes once
   * per (asset, document); concurrent askers join the in-flight bake.
   * `signal` detaches THIS asker only.
   *
   * plan-650 Phase 5 (SOL-Finding 3/6, R2-Finding 4): `overrides` are THIS
   * placement's `AssetOverrides`; their `ParametricComponent.Values` pick the
   * parametric variant (a derived `#param:` bake of the same base key, values
   * at the baked default = the base bake). Every caller passes them: the
   * deferred reload (the reference node's), a copy (the source's), a restore /
   * undo (the record's). Absent = the standard variant.
   */
  resolveBaked(
    ref: PlacementRef,
    opts?: { signal?: AbortSignal; overrides?: AssetOverrides | null; scope?: DocumentScope; referenceClaims?: readonly IncomingReferenceClaim[]; requireParametricSuccess?: boolean; parametricRun?: import('./rv-parametric-request').ParametricRunOptions; armed?: ArmedReferenceSource | null },
  ): Promise<BakedAsset> {
    const scope = opts?.scope ?? null;
    // plan-2812: a job resolves under the binding it captured (none: the instancer's own); an expired one is refused (A1).
    const armed = opts?.armed ?? this._refSource;
    if (!this._refLive(armed)) return Promise.reject(new Error('The opened document changed.'));
    if (!armed && isStrictDocumentRef(ref, scope)) return this._resolveStrictBaked(ref, scope, opts);
    const source = armed ? this._fromSource(armed, ref, scope) : this.sourceOf(ref, scope) ?? this._fallbackSource(ref, scope);
    if (!source && armed) return Promise.reject(new Error(`"${assetKeyOf(ref)}" is not part of the opened source.`));
    if (!source) {
      // A strict verdict (ambiguous legacy path) is reported with its reason.
      const r = ref.catalogId ? resolveDocumentRef(ref, scope) : null;
      if (r && 'missing' in r && r.strict) return Promise.reject(new Error(r.reason));
      return Promise.reject(new Error(
        isProjectDocumentId(ref.catalogId ?? '')
          ? `Project asset "${ref.catalogId}" is not in the active project.`
          : `Entry "${ref.catalogId}" has no glbUrl and no registry origin.`,
      ));
    }
    const parametric = parametricRequestsOf(opts?.overrides);
    return this.modelCache.getOrLoadBaked(source.key, source.resolve, {
      signal: opts?.signal,
      requireParametricSuccess: opts?.requireParametricSuccess,
      parametricRun: opts?.parametricRun,
      referenceClaims: opts?.referenceClaims,
      ...(parametric.length > 0 ? { parametric } : {}),
    });
  }

  /**
   * plan-778 F4 / plan-780 R1: the baked asset of a STRICT reference. Waits for
   * its ONE library, then resolves there or rejects — never a fallback. A
   * rejection is not cached, so a later attempt bakes normally (F8).
   */
  private async _resolveStrictBaked(
    ref: PlacementRef,
    scope: DocumentScope,
    opts?: { signal?: AbortSignal; overrides?: AssetOverrides | null; referenceClaims?: readonly IncomingReferenceClaim[]; requireParametricSuccess?: boolean; parametricRun?: import('./rv-parametric-request').ParametricRunOptions },
  ): Promise<BakedAsset> {
    const r = await resolveDocumentRefSettled(ref, scope);
    if (!('hit' in r)) throw new Error(unresolvedReason(ref, r));
    const source = sourceOfHit(r.hit);
    const parametric = parametricRequestsOf(opts?.overrides);
    return this.modelCache.getOrLoadBaked(source.key, source.resolve, {
      signal: opts?.signal,
      requireParametricSuccess: opts?.requireParametricSuccess,
      parametricRun: opts?.parametricRun,
      referenceClaims: opts?.referenceClaims,
      ...(parametric.length > 0 ? { parametric } : {}),
    });
  }

  /**
   * The host's resolver as a source (plan-757 Phase 2b, `deps.resolveReference`)
   * for a reference {@link sourceOf} cannot place: keyed by the reference's
   * bare identity (the same key {@link keyOf} gives it), transport = whatever
   * the host resolves. `null` without a host resolver or an identity, and for a
   * strict or ambiguous reference (plan-780 D2, contract node-identity 4).
   */
  private _fallbackSource(ref: PlacementRef, scope: DocumentScope): PlacementSource | null {
    if (isStrictDocumentRef(ref, scope)) return null;
    const resolve = this._deps.resolveReference;
    const key = assetKeyOf(ref);
    if (!resolve || !key) return null;
    if (ref.catalogId) {
      const r = resolveDocumentRef(ref, scope);
      if ('missing' in r && r.strict) return null;
    }
    return {
      key,
      resolve: async () => {
        const resolved = await resolve(ref);
        if (!resolved) throw new Error(`Reference "${key}" resolves to nothing (no library source, project document or file).`);
        return resolved;
      },
    };
  }

  /** The cached baked asset of a reference, if it is warm and alive (no load). */
  peekBaked(ref: PlacementRef, scope: DocumentScope = null): BakedAsset | undefined {
    const source = this.sourceOf(ref, scope);
    const baked = source ? this.modelCache.peekBaked(source.key) : undefined;
    return baked && !baked.disposed ? baked : undefined;
  }

  /** Warm the caches for a reference — fire-and-forget, never rejects. */
  prefetch(ref: PlacementRef, opts?: { bake?: boolean; scope?: DocumentScope }): void {
    const source = this.sourceOf(ref, opts?.scope ?? null);
    if (!source) return;

    if (source.resolve) this.modelCache.prefetchResolved(source.key, source.resolve, opts);
    else this.modelCache.prefetch(source.key, opts);
  }

  /**
   * A drawable CLONE of the reference — the drag ghost and the thumbnail.
   *
   * GEOMETRY ONLY (plan-754 §2.6 class (b)): after a destructive bake this is a
   * clone of the pruned template, so it carries every triangle of the asset but
   * not its source CAD hierarchy. Whoever needs that asks {@link decodeFreshModel}.
   */
  loadModel(ref: PlacementRef, opts?: { signal?: AbortSignal; scope?: DocumentScope }): Promise<Group> {
    const source = this.sourceOf(ref, opts?.scope ?? null);
    if (!source) return Promise.reject(new Error(`Entry "${ref.catalogId}" has no glbUrl and no registry origin.`));
    return source.resolve
      ? this.modelCache.getOrLoadResolved(source.key, source.resolve, opts)
      : this.modelCache.getOrLoad(source.key, opts);
  }

  /**
   * The FULL source tree of the reference, freshly decoded and uncached
   * (plan-754 §2.6 class (c)).
   *
   * The one door to the hierarchy a destructive bake consumed. Costs a parse
   * every time by design — its callers either edit the tree or consume it, so
   * handing two of them the same object would be a bug, not a saving.
   */
  decodeFreshModel(ref: PlacementRef, opts?: { signal?: AbortSignal; scope?: DocumentScope; readOnly?: boolean }): Promise<Group> {
    const source = this.sourceOf(ref, opts?.scope ?? null);
    if (!source) return Promise.reject(new Error(`Entry "${ref.catalogId}" has no glbUrl and no registry origin.`));
    return this.modelCache.decodeFresh(source.key, source.resolve, opts);
  }

  /** Drop the decoded master + bakes of a reference (editor-save invalidation). */
  invalidate(ref: PlacementRef, scope: DocumentScope = null): void {
    const source = this.sourceOf(ref, scope);
    if (source) this.modelCache.invalidate(source.key);
  }

  /**
   * plan-774 F6 — a DOCUMENT was written (`document-saved`): retire every
   * cache entry baked from it, so the next placement of it (a Back after a
   * descend-save above all) bakes the new bytes. Keyed by document id (plan-780
   * R3) in `doc.scope` (absent: every loaded library holding it), plus entries
   * whose key or url ends in the path. Over-matching costs a re-bake, never a
   * wrong picture. Returns the keys invalidated.
   */
  invalidateDocument(doc: { documentId?: string | null; relPath?: string | null; scope?: DocumentScope }): string[] {
    const path = (doc.relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    const keys = new Set<string>();
    const documentId = doc.documentId ?? '';
    if (documentId) {
      const key = this.keyOf({ catalogId: documentId, glbUrl: '' }, doc.scope ?? null);
      if (key) keys.add(key);
      if (doc.scope === undefined) {
        for (const { providerId, source } of listLibrarySources()) {
          if (providerId !== LIBRARY_PROJECTS_PROVIDER_ID || !source.loaded) continue;
          let held = false;
          try { held = source.getEntry(documentId) !== null; } catch { held = false; }
          if (held) keys.add(resolvedCacheKey(providerId, source.id, documentId));
        }
      }
    }
    if (path && this._cache) {
      for (const e of this._cache.knownEntries()) {
        if (addressesPath(e.key, path) || addressesPath(e.url, path)) keys.add(e.key);
      }
    }
    if (this._cache) for (const key of keys) this._cache.invalidate(key);
    return [...keys];
  }

  // ── Materialise / release — the ONE order ───────────────────────────

  /** A fresh transform-neutral placement root for `baked` (named after the master). */
  createRoot(baked: BakedAsset): Group {
    const root = new Group();
    root.name = baked.template.name || 'Asset';
    return root;
  }

  /** A transient host using the SAME cache and placement recipe, with its own
   * registry, queue and budgets. It cannot register runtime components or change
   * the document's scene-ready state. Its teardown never retires the shared cache. */
  createPreviewInstancer(onError?: (error: Error) => void): PlacementInstancer {
    const registry = new BakeRegistry();
    const preview = new PlacementInstancer({
      bakeRegistry: () => registry,
      resolveReference: this._deps.resolveReference,
      applyRenderMode: this._deps.applyRenderMode,
      maxPlacementsPerLoad: this.maxPlacementsPerLoad,
      onNestedRefused: refusal => onError?.(new Error(`Preview reference could not be materialized (${refusal.reason})`)),
      onCapReached: info => onError?.(new Error(`Preview exceeds the placement limit (${info.cap})`)),
    });
    preview._cache = this.modelCache;
    preview._borrowedCache = true;
    preview._documentKey = this._documentKey;
    preview._refSource = this._armed ? { source: this._armed.source, openId: undefined } : this._refSource; // pinned; an expired binding stays its lock (A1)
    preview.maxParametricTreePlacements = this.maxParametricTreePlacements;
    preview.maxParametricTreeVertices = this.maxParametricTreeVertices;
    return preview;
  }

  /**
   * Instantiate `baked` under `root` — synchronous, no host knowledge, ONE
   * fixed order for every entry:
   *
   *   thaw root → markers → instantiate → subtree markers → shadow flags →
   *   pivot → overrides → world matrices → render mode → nested references
   *
   * `root` is a fresh {@link createRoot} (live drop, duplicate, restore), the
   * emptied placeholder root (draft swap) or the deferred reference node
   * (reload). It is never moved: the pivot shifts CHILD positions only.
   * Everything host-specific — parenting, floor align, unique name, id maps,
   * runtime registration, snap ports, bindings, selection, undo — is the
   * caller's, around this call.
   *
   * The LAST step (plan-757 Phase 2, F1/F8) scans the fresh instance for
   * reference nodes and queues each as a placement of its own — on every
   * entry, so a live drop of an asset with nested references fills them in as
   * a reload does. Mid-session that flips `state` to `materializing` (no
   * settle: no load is open); a host that needs the nested content joins
   * {@link whenMaterialized}. `hooks` are the parent's deferred hooks, of which
   * a nested entry takes `resolveUrl` / `isLive` only (never `register` /
   * `missing`: a nested instance is content, not a record).
   */
  materialize(root: Object3D, baked: BakedAsset, spec: MaterializeSpec, hooks?: DeferredPlacementHooks): PlacementInstance {
    if (!spec.synthetic && isAssetSocket(root)) {
      const counter = socketCounterSnap(root, baked.template);
      const refusal = socketCounterSnapRefusal(counter);
      const problemId = `socket-counter-snap-offset:${root.uuid}`;
      clearProblem(problemId);
      if (refusal) reportProblem({
        id: problemId, severity: 'warning', code: 'socket-counter-snap-offset',
        title: 'Socket tool requires unsupported seating', detail: refusal,
        nodePath: NodeRegistry.computeNodePath(root),
      });
      if (counter && counter.matches > 1) console.info(`[socket] ${root.name}: using first counter-snap "${counter.node.name}" of ${counter.matches} in document order`);
    }
    // The loader's freeze pass turns an empty static root's matrix update off;
    // a placement moves as a unit. No-op for a fresh root.
    root.matrixAutoUpdate = true;
    root.matrixWorldAutoUpdate = true;

    if (spec.nestedOf) stampNestedPlacementMarkers(root, spec.nestedOf, spec.id);
    else if (isAssetSocket(root)) {
      // A socket's authored components belong to its file, never to the tool.
      root.userData._layoutObject = true;
      root.userData._layoutId = spec.id;
      delete root.userData[PLACEMENT_PENDING_KEY];
    } else {
      stampPlacementMarkers(root, spec.id, spec.label, spec.catalogId);
      mergeAuthoredLayoutObject(root);
    }
    // What RVSource's self-template detection compares against — the name
    // BEFORE any unique-name suffix the host adds.
    root.userData._originalName ??= root.name;

    const registry = this.bakeRegistry;
    const instance = registry.instantiate(baked, root);
    this._materializations.set(instance, { spec, hooks });
    // Every occurrence carries its OWN download verdict, including nested/late ones.
    carryByteOrigin(root, byteOriginOf(baked));
    if (!spec.synthetic) { bumpModelEditEpoch('placement-instance'); clearProblem(`parametric-variant-budget:${spec.id}`); }
    // F7: the trust the chain above withholds is a property of the instance (absent = no chain).
    instance.chainState = spec.chainState;
    root.traverse(markLayoutObject);
    applyShadowFlags(root);
    if (spec.pivot !== false) pivotWithDriveHomeStamps(root);
    this._applyOverrides(instance, spec);
    this._afterCarry.apply(root, true); // plan-2580: the outer entry's carried part, after this carry
    root.updateMatrixWorld(true);
    this._deps.applyRenderMode?.(root);
    this._queueNested(instance, spec, hooks);
    if (spec.synthetic) {
      stripIdentity(root);
      root.traverse((node) => {
        node.userData._rvSynthetic = true;
        delete node.userData._layoutId;
        delete node.userData._layoutNestedOf;
        delete node.userData._layoutNestedId;
      });
    }
    return instance;
  }

  /**
   * Release the instance rooted at `root` AND every nested instance under it
   * (F4 — `BakeRegistry.releaseSubtree`, innermost first). False when nothing
   * under `root` was an instance.
   */
  release(root: Object3D): boolean {
    const registry = this.bakeRegistry;
    for (const [node, entry] of this._deferredEntries) {
      for (let cur: Object3D | null = node; cur; cur = cur.parent) {
        if (cur !== root) continue;
        this._deferredEntries.delete(node);
        this._unresolved.delete(entry.id);
        break;
      }
    }
    if (this._unresolved.size === 0) this._clearUnresolved();
    const released = new Set(registry.instanceRootsUnder(root));
    this._afterCarry.forget(released);
    for (const r of released) {
      this._ownedRoots.delete(r);
      clearProblem(`socket-counter-snap-offset:${r.uuid}`);
    }
    // A released placement takes what it routed and what was routed into it along
    // (a removal is no orphan); a re-materialisation routes again.
    for (const [occ, inst] of this._instanceByOcc) {
      if (!released.has(inst.root)) continue;
      this._instanceByOcc.delete(occ);
      this._dropRoutedFrom(occ);
      this._routed.delete(occ);
    }
    for (const [id, live] of this._liveQualified) if (released.has(live.instance.root)) this._liveQualified.delete(id);
    if (this._liveQualified.size === 0) this._stopLiveWatch();
    const removed = registry.releaseSubtree(root) > 0;
    if (removed && !root.userData._rvSynthetic) bumpModelEditEpoch('placement-removal');
    return removed;
  }

  /** The instance whose root is `root`, or null. */
  instanceOf(root: Object3D): PlacementInstance | null {
    return this.bakeRegistry.instanceOf(root);
  }

  /**
   * Reconcile an outer placement's effective component overrides without rebuilding
   * its runtime or pose. Only declared sockets whose reference changed are unseated.
   * The ordinary queue owns loading, readiness, failure reporting and document aborts.
   */
  private readonly _socketPreparation = new Set<Object3D>();

  socketSwapInProgress = false;

  async runSocketSwapTransaction<T>(run: () => Promise<T>): Promise<T> {
    this.socketSwapInProgress = true;
    try { return await run(); }
    finally { this.socketSwapInProgress = false; }
  }

  /** Preparation records document ops while A is absent. The subsequent socket
   * write materializes B with the complete prepared override set. Rollback runs
   * after this scope ends, so ordinary inverse reconciliation remains awaited. */
  async prepareSocketSwap(nodes: Object3D[], prepare: () => Promise<void>): Promise<void> {
    socketPreparations.set(this, this._socketPreparation);
    for (const node of nodes) this._socketPreparation.add(node);
    try { await prepare(); }
    finally { for (const node of nodes) this._socketPreparation.delete(node); }
  }

  async reconcile(referenceNode: Object3D, options: { strict?: boolean } = {}): Promise<void> {
    if (this._socketPreparation.has(referenceNode)) return;
    const generation = this._generation;
    do {
      await this.whenMaterialized();
      if (generation !== this._generation) return;
    } while (this.state === 'materializing');
    const outer = this.instanceOf(referenceNode);
    if (!outer || outer.released || referenceNode.userData._rvSynthetic) return;
    const id = this._materializations.get(outer)?.spec.id;
    if (!id) return;
    let changed: Object3D[] = [];
    // Track the reconciliation itself in the ordinary queue. Removal listeners
    // joining whenSceneReady must not see an idle gap before replacements queue.
    const step = this._queue.then(async () => {
      const { reconcileSockets } = await import('./rv-placement-sockets');
      if (generation !== this._generation || outer.released) return;
      changed = await reconcileSockets(referenceNode, {
        placements: this,
        materializations: this._materializations,
        socketReferences: this._socketReferences,
        deferredEntries: this._deferredEntries,
        unresolved: this._unresolved,
        applyOverrides: (instance, spec) => {
          this._applyOverrides(instance, spec);
          // A surviving child has just reapplied its own layers. As on fresh
          // materialisation, its receiving root gets the deferred outer layer last.
          this._afterCarry.apply(instance.root, false);
        },
        queueNested: (instance, spec, hooks, nodes) => this._queueNested(instance, spec, hooks, nodes),
        clearUnresolved: () => this._clearUnresolved(),
        load: this._switch,
        onReresolve: (entry) => this._deps.onReresolve?.(entry),
        unmaterialize: (entry) => this._deps.unmaterializeDefault?.(entry),
      });
    });
    const settled = step.then(() => undefined, () => undefined);
    const tracked = settled.then(() => {
      if (this._materializing.get(id) === tracked) this._materializing.delete(id);
      this._notifyIdle();
    });
    this._materializing.set(id, tracked);
    this._queue = settled;
    this._publishState();
    await this.whenMaterialized();
    await step;
    if (options.strict) for (const socket of changed) this.assertSocketMaterialized(socket);
  }

  /** A reference node authored in the open file (socket or ordinary placement)
   * has no containing template to rescan. Strict creation awaits nested content. */
  async reconcileSocket(node: Object3D, options: { strict?: boolean } = {}): Promise<void> {
    if (this._socketPreparation.has(node)) return;
    const generation = this._generation;
    await this.whenMaterialized();
    if (generation !== this._generation) throw new Error('The socket document changed');
    const ref = getAssetReference(node);
    const id = identityIdOf(node);
    if (!id) throw new Error('The socket has no document identity');
    const entry: DeferredPlacementEntry = { node, id, occurrence: id, label: node.name,
      ref: { catalogId: ref?.assetId ?? '', ...qualifierFieldsOf(ref), ...(ref?.path ? { glbUrl: ref.path } : {}) },
      pivot: false, chain: this._documentChain(), depth: 0, scope: this.referenceScopeOf(node) };
    // New socket values are strict. History/ordinary edits use the loader's
    // missing-reference placeholder if the saved reference cannot load.
    if (options.strict && ref && ref.enabled !== false) await this.resolveBaked(entry.ref, { scope: entry.scope });
    if (generation !== this._generation) throw new Error('The socket document changed');
    this.removeSocketContent(node);
    if (ref) {
      markDeferredPlacement(node, id);
      this.materializeDeferred([entry]);
      await this.whenMaterialized();
      if (generation !== this._generation) throw new Error('The socket document changed');
      if (options.strict) this.assertSocketMaterialized(node);
    }
    this._socketReferences.set(node, assetReferenceIdentityKey(node.userData.realvirtual?.AssetReference));
  }

  /** True after reconciliation, including an ordinary missing-reference placeholder. */
  isSocketContentCurrent(node: Object3D): boolean {
    const ref = getAssetReference(node);
    return this._socketReferences.get(node) === assetReferenceIdentityKey(node.userData.realvirtual?.AssetReference)
      && (!ref || ref.enabled === false || this.isPlacementRegistered(node) || node.children.some(isMissingReferencePlaceholder));
  }

  /** Release runtime content, nested instances and registrations while retaining
   * the open file's reference node and its authored values. Also used by placement undo. */
  removeSocketContent(node: Object3D): void {
    const previous = this._deferredEntries.get(node);
    const id = identityIdOf(node);
    if (!id) throw new Error('The socket has no document identity');
    const entry: DeferredPlacementEntry = previous ?? { node, id, occurrence: id, label: node.name, ref: { catalogId: '' } };
    for (const child of [...this._deferredEntries.values()]) {
      if (child.node !== node && !node.getObjectByProperty('uuid', child.node.uuid)) continue;
      this._switch.uncount(child);
      this._switch._data.delete(child.node);
      this._switch.runtime?.discard(child.node);
    }
    if (previous || this.instanceOf(node) || node.children.some(isMissingReferencePlaceholder)) this._deps.unmaterializeDefault?.(entry);
    this.release(node);
    clearPlacementPlaceholders(node);
    delete node.userData[PLACEMENT_PENDING_KEY];
    this._socketReferences.set(node, '');
    this._deps.onReresolve?.(entry);
  }

  private assertSocketMaterialized(node: Object3D): void {
    const ref = getAssetReference(node);
    if (ref && ref.enabled !== false && !this.isPlacementRegistered(node)) {
      throw new Error(`Socket content could not be materialised: ${ref.assetId}`);
    }
    if (ref && ref.enabled !== false) node.traverse(child => {
      if (isMissingReferencePlaceholder(child)) throw new Error(`Socket content contains a failed reference: ${ref.assetId}`);
    });
  }

  // ── Deferred placements of a loaded layout document ─────────────────

  /**
   * Materialise the deferred placement roots of a load (plan-753, Reload =
   * shared instances). The deferred mark is consumed HERE, synchronously — an
   * entry is materialised once, whoever asks first (the planner in
   * `adoptPlacements`, else the viewer after `onModelLoaded`).
   *
   * Grouped by asset, smaller assets first when the references carry bounds:
   * an occurrence's chunks appear as early as they can, and the largest bake
   * never delays every smaller one. One bake per asset — later occurrences
   * join the in-flight bake.
   *
   * @returns the number of entries queued.
   */
  materializeDeferred(entries: readonly DeferredPlacementEntry[], hooks?: DeferredPlacementHooks): number {
    const generation = this._generation;
    const armed = this._refSource; // plan-2812: captured per job until it settles; A1: an expired one too — abandoned before any resolver
    const groups = new Map<string, DeferredPlacementEntry[]>();
    let queued = 0;
    for (const e of entries) {
      // Embedded provenance is never reloaded, even if a caller marked it deferred.
      if (placementSwitchRefusal(e.node)) continue;
      this._switch.remember(e, hooks);
      if (this._switch.skipDisabled(e)) continue;
      if (!getDeferredPlacement(e.node) || this._materializing.has(e.id)) continue;
      clearDeferredPlacement(e.node);
      this._switch.queued(e);
      this._deferredEntries.set(e.node, e);
      // plan-780 R1/R2: the entry's own scope decides; a pending strict ref resolves in `_materializeOne`.
      const scope = e.scope ?? null;
      if (!armed && isStrictDocumentRef(e.ref, scope)) {
        const r = resolveDocumentRef(e.ref, scope);
        const effective = 'hit' in r ? effectiveRefOf(r.hit) : null;
        if (effective) e.ref = effective;
      }
      // plan-612 #149: still a placement root for the signal scope while its
      // asset bakes (`rv-instance-scope` reads it; the stamp removes it).
      e.node.userData[PLACEMENT_PENDING_KEY] = true;
      const key = isStrictDocumentRef(e.ref, scope) ? strictKeyOf(e.ref, scope) : (e.ref.catalogId || e.ref.glbUrl || e.id);
      const group = groups.get(key);
      if (group) group.push(e); else groups.set(key, [e]);
      queued++;
    }
    if (queued === 0) return 0;
    this._total += queued;

    // `sort` is stable: groups without bounds keep document order, after the sized ones.
    const ordered = [...groups.values()].sort((a, b) => boundsVolume(a[0].node) - boundsVolume(b[0].node));
    for (const group of ordered) {
      const step = this._queue.then(() => Promise.all(group.map((entry) =>
        this._materializeOne(entry, hooks, generation, armed)
          .catch((err) => {
            if (hooks?.synthetic) hooks.missing?.(entry, err);
            else console.warn(`[PlacementInstancer] Could not restore "${entry.label}": ${err}`);
          }),
      )));
      const settled = step.then(() => undefined, () => undefined);
      for (const entry of group) {
        const tracked: Promise<void> = settled.then(() => {
          if (this._materializing.get(entry.id) === tracked) this._materializing.delete(entry.id);
          this._notifyIdle();
        });
        this._materializing.set(entry.id, tracked);
      }
      this._queue = settled;
    }
    this._publishState();
    return queued;
  }

  /**
   * THE scene-completeness state: `materializing` while at least one deferred
   * placement of the current document is queued or baking. Until it is `idle`
   * again those placements are missing from the scene graph, the NodeRegistry,
   * the SignalStore, snap pairing, bounds and the transport topology.
   */
  get state(): PlacementsState {
    return this._materializing.size > 0 || this._switch.switching ? 'materializing' : 'idle';
  }

  /** Counters of the current document's deferred placements. */
  get progress(): PlacementsProgress {
    const pending = this._materializing.size;
    return {
      state: this.state,
      total: this._total,
      materialized: this._materialized,
      pending,
      missing: Math.max(0, this._total - this._materialized - pending),
    };
  }

  /**
   * The load's deferred placements are all queued (the viewer calls this right
   * after it emitted `model-loaded`). From here on the instancer owes exactly
   * ONE `onSettled` for this load: at once when nothing is pending (a document
   * without references included), else when the queue drains, else — with
   * `aborted: true` — on the document change that overtakes it.
   */
  sealLoad(): void {
    this._loadOpen = true;
    this._settleIfIdle();
  }

  /** True while `id` waits for / runs its materialisation. */
  isMaterializing(id: string): boolean {
    return this._materializing.has(id);
  }

  /**
   * Resolves when the build and switch queues of the CURRENT load are empty —
   * every deferred placement instantiated, or failed into its placeholder.
   * Also resolves on a document change / abort: the orphaned materialisations
   * of the previous document write nothing and are no longer waited for.
   */
  whenMaterialized(): Promise<void> {
    return this.state === 'idle' ? Promise.resolve() : new Promise<void>(resolve => { this._idleWaiters.push(resolve); });
  }

  _notifyIdle(): void {
    if (this._materializing.size > 0) return;
    this._settleRouted();
    this._publishState();
    // The event first: a `whenMaterialized()` continuation then already sees
    // what the `placements-materialized` listeners did (camera refit, DES bind).
    this._settleIfIdle();
    this._switch.notifyBuildsReady();
    if (this._switch.switching) return;
    const waiters = this._idleWaiters; this._idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private _settleIfIdle(): void {
    if (!this._loadOpen || this._materializing.size > 0 || this._switch.switching) return;
    this._loadOpen = false;
    this._emitSettled(false);
  }

  private _emitSettled(aborted: boolean): void {
    // plan-774 F6: the load after a kept release settled (or was overtaken) —
    // whatever it did not claim is retired now, before anyone is told.
    this._endKeptWindow();
    const onSettled = this._deps.onSettled;
    if (!onSettled) return;
    try {
      onSettled({
        aborted,
        total: this._total,
        materialized: this._materialized,
        missing: aborted ? 0 : Math.max(0, this._total - this._materialized),
      });
    } catch (err) {
      console.warn(`[PlacementInstancer] onSettled failed: ${err}`);
    }
  }

  private _publishState(): void {
    const state = this.state;
    if (state === this._lastState) return;
    this._lastState = state;
    try { this._deps.onStateChanged?.(state); } catch (err) {
      console.warn(`[PlacementInstancer] onStateChanged failed: ${err}`);
    }
  }

  private async _materializeOne(
    entry: DeferredPlacementEntry,
    hooks: DeferredPlacementHooks | undefined,
    generation: number,
    armed: ArmedReferenceSource | null = null,
  ): Promise<void> {
    // plan-2812 F4: a document change abandons the job, also when it only changed the open.
    const live = (): boolean => generation === this._generation && this._refLive(armed);
    if (!live()) return;
    const skipDisabled = (): boolean => this._switch.skipCounted(entry);
    if (skipDisabled()) return;
    const overrides = getAssetOverrides(entry.node) ?? hooks?.overridesOf?.(entry) ?? null;
    const missing = hooks?.missing ?? (hooks?.synthetic ? undefined : this._deps.missingDefault);

    const scope = entry.scope ?? null;
    let baked: BakedAsset;
    try {
      const { resolveDeferredBake } = await import('./rv-placement-deferred-bake');
      const resolved = await resolveDeferredBake(this, entry, hooks, {
        overrides, scope, signal: this._documentAbort.signal,
        current: live, skipDisabled, armed,
        referenceClaims: () => occurrenceReferenceClaims(entry.node, entry.occurrence),
      });
      if (!resolved) return;
      baked = resolved;
    } catch (err) {
      if (!live()) return;
      if (skipDisabled()) return;
      this._flushRouted(entry.occurrence, 'placement-missing');
      missing?.(entry, err);
      if (!hooks?.synthetic && !armed) this._recordUnresolved(entry, hooks); // a source's answer is final
      return;
    }
    // The load moved on while the asset baked (clearModel / a newer document):
    // the root is no longer part of the live model — nothing to attach to.
    if (!live() || baked.disposed) return;
    const isLive = hooks?.isLive ?? this._deps.isLive;
    if (isLive && !isLive(entry.node)) return;
    if (skipDisabled()) return;
    if (!this._chargeParametricVertices(entry, baked)) return;

    // plan-652 Phase 3 (§2.4.3 #2): the build below is synchronous — activate the
    // features this placement's components need first. The asset's types are cached
    // per baked asset (a cache hit asks again, a no-op once active); override types
    // are added per placement (SOL #2). A failed activation is reported by the
    // loader and does not lose the placement.
    if (this._deps.ensureComponentTypes && !hooks?.synthetic) {
      const types = new Set(componentTypesOf(baked));
      // plan-769: overrides are `byAddress` (+ the read-only `legacyByPath` bridge).
      addPatchTypes(types, overrides?.byAddress);
      addPatchTypes(types, overrides?.legacyByPath);
      try {
        await this._deps.ensureComponentTypes(types);
      } catch (err) {
        console.warn(`[PlacementInstancer] feature activation for "${entry.label}" failed: ${err}`);
      }
      if (!live() || baked.disposed) return;
      if (isLive && !isLive(entry.node)) return;
      if (skipDisabled()) return;
    }

    // The ONE order — its last step queues the nested references of this
    // instance (F1/F8), synchronously, while this entry's id is still in
    // `_materializing`: `_notifyIdle` / `_settleIfIdle` cannot see an empty
    // queue between the outer instance and its nested ones, and
    // `placements-materialized` fires after the innermost.
    const instance = this.materialize(entry.node, baked, {
      synthetic: hooks?.synthetic,
      id: entry.id, label: entry.label, catalogId: entry.ref.catalogId, overrides,
      // The pivot rule of the reference node, not of the entry point (spike S2 finding 3).
      pivot: entry.pivot,
      chain: entry.chain, depth: entry.depth, chainState: entry.chainState,
      occurrence: entry.occurrence, nestedOf: entry.nestedOf,
      paramDepth: entry.paramDepth, paramRoot: entry.paramRoot,
      // plan-780 2.1 / plan-2812: nested refs resolve in the source (document) the content came from.
      scope: armed ? armed.source.scopeOfKey(baked.assetId) ?? scope : placedContentScope(entry.ref, baked.assetId, scope),
    }, hooks);
    if (!live()) return;
    this._materialized++;
    this._switch.built(entry);
    // F11: a throwing host registration neither loses the instance nor its
    // nested references (those are queued already) — it is reported.
    try {
      withSocketRegistration(entry.node, () => {
        if (hooks?.synthetic) {
          // A preview has no host registry, behaviours, snap ports or document path.
        } else if (hooks?.register) {
          hooks.register(entry, instance);
        } else {
          this._ownedRoots.add(entry.node);
          this._deps.registerDefault?.(entry, instance);
        }
      });
      this._registeredPlacements.add(instance);
    } catch (err) {
      console.warn(`[PlacementInstancer] register of "${entry.label}" failed: ${err}`);
      try { this._deps.onRegisterFailed?.(entry, err); } catch (e) {
        console.warn(`[PlacementInstancer] onRegisterFailed failed: ${e}`);
      }
    }
    if (!live()) return;
    if (isQualifiedRef(entry.ref) && !hooks?.synthetic && !armed) this._trackLiveQualified(entry, hooks, instance);
    // plan-2325: init work (`rv-init-work.ts`) is part of the materialisation.
    if (!hooks?.synthetic) await whenInitWorkSettled();
  }

  private readonly _registeredPlacements = new WeakSet<PlacementInstance>();
  /** Phase 3 verifies the host hook completed, even when it threw after registering ids. */
  isPlacementRegistered(node: Object3D): boolean { const i = this.instanceOf(node); return i !== null && this._registeredPlacements.has(i); }
  /** Remembered recipes include disabled occurrences and retain their original hooks. */
  placementEntries(): readonly DeferredPlacementEntry[] { return [...this._deferredEntries.values()]; }
  refreshEnabledBase(node: Object3D): void { this._switch.refreshBase(node); }
  setEnabledAssignments(assignments: ReadonlyMap<string, boolean | undefined> | null): void { this._switch._enabledAssignments = assignments === null ? null : new Map(assignments); }
  enabledOf(entry: Pick<DeferredPlacementEntry, 'node' | 'occurrence'>): boolean { return this._switch.enabledOf(entry); }
  /** Caller sets the assignment first. Returns reference roots reset by this switch; stale/no-op requests return [].
   * Phase 3 must rebind surviving consumers (plan-2405 2.1 4a), then reset once. */
  disablePlacement(entry: DeferredPlacementEntry, hooks?: DeferredPlacementHooks): Promise<readonly Object3D[]> { return this._switch.request(entry, false, hooks); }
  /** Same rebind seam as disablePlacement; resolves after nested content and init settle. */
  enablePlacement(entry: DeferredPlacementEntry, hooks?: DeferredPlacementHooks): Promise<readonly Object3D[]> { return this._switch.request(entry, true, hooks); }

  /**
   * plan-769 Phase 4b — the overrides of a fresh instance: its OWN record and every
   * override an outer placement routed into its occurrence, as layers of ONE
   * `applyOverrideLayers` call (outer wins). What aims further down is routed on.
   */
  _applyOverrides(instance: PlacementInstance, spec: MaterializeSpec): void {
    const occ = spec.occurrence ?? spec.id;
    const depth = spec.depth ?? 0;
    const context = { occurrence: occ.includes('/') ? occ.slice(0, occ.lastIndexOf('/')) : '' };
    const routed = this._routed.get(occ) ?? [];
    // Recompute verdicts for this storing placement, including removed keys.
    // History may briefly apply B's keys to A before restoring A's override bag.
    clearOverrideOrphanedProblemsAt(NodeRegistry.computeNodePath(instance.root) || instance.root.name);
    const layers: InstanceOverrideLayer[] = [];
    if (spec.overrides) layers.push({ overrides: spec.overrides, depth, own: true, context });
    for (const r of routed) layers.push({ overrides: r.overrides, depth: r.depth, source: r.source, context: r.context });
    // This placement re-derives everything it routes (a re-materialisation replaces).
    this._dropRoutedFrom(occ);
    this._afterCarry.take(instance, layers, occ, routed);
    this._instanceByOcc.set(occ, instance);
    if (layers.length === 0) return;
    const results = this.bakeRegistry.applyOverrideLayers(instance, layers);
    const offset = spec.overrides ? 1 : 0;
    const root = instance.root;
    const ownSource = (n: NestedOverride): RoutedOverride['source'] => ({
      nodePath: NodeRegistry.computeNodePath(root) || root.name,
      label: root.name,
      assetId: instance.baked.assetId,
      occurrence: occ,
      key: n.key,
      addressing: n.addressing,
    });
    results.forEach((res, i) => {
      const from = i < offset ? null : routed[i - offset]!;
      for (const n of res.nested) {
        this._deliver(occurrenceBelow(occ, n.segments), {
          sourceOcc: from ? from.sourceOcc : occ,
          context: from ? from.context : context,
          depth: from ? from.depth : depth,
          overrides: remainderOverrides(n),
          source: from ? from.source : ownSource(n),
        });
      }
    });
  }

  /** Route one override to `target`; applied at once when that occurrence is live. */
  private _deliver(target: string, entry: RoutedOverride): void {
    const list = this._routed.get(target) ?? [];
    const at = list.findIndex((e) => e.sourceOcc === entry.sourceOcc && e.source.key === entry.source.key);
    if (at >= 0) list[at] = entry; else list.push(entry);
    this._routed.set(target, list);
    const inst = this._instanceByOcc.get(target);
    if (!inst || inst.released) return;
    const [res] = this.bakeRegistry.applyOverrideLayers(inst, [this._afterCarry.deliver(inst, { overrides: entry.overrides, depth: entry.depth, source: entry.source, context: entry.context }, entry)]);
    for (const n of res?.nested ?? []) {
      this._deliver(occurrenceBelow(target, n.segments), { ...entry, overrides: remainderOverrides(n) });
    }
  }

  /** Forget what the placement at `sourceOcc` routed (it is about to route again). */
  private _dropRoutedFrom(sourceOcc: string): void {
    this._afterCarry.drop(sourceOcc);
    for (const [target, list] of this._routed) {
      const keep = list.filter((e) => e.sourceOcc !== sourceOcc);
      if (keep.length === list.length) continue;
      if (keep.length > 0) this._routed.set(target, keep); else this._routed.delete(target);
    }
  }

  _flushRouted(occurrence: string, reason: OrphanReason): void { this._routing.flushRouted(occurrence, reason); }
  private _settleRouted(): void { this._routing.settleRouted(target => { const inst = this._instanceByOcc.get(target); return !!inst && !inst.released; }); }
  get routedOverrideCount(): number { return this._routing.routedOverrideCount; }

  /**
   * Queue the reference nodes inside a fresh instance as placements of their
   * own (F8) — the last step of {@link materialize}. Refusals: cycle / depth
   * per node to `deps.onNestedRefused` (the host draws the hole), the per-load
   * cap as ONE aggregated `deps.onCapReached` (F9). The rest is marked
   * deferred and handed to {@link materializeDeferred} — one bake per nested
   * asset, later occurrences (every instance of the parent) join it.
   */
  private _queueNested(instance: PlacementInstance, spec: MaterializeSpec, hooks: DeferredPlacementHooks | undefined, changedNodes?: readonly Object3D[]): void {
    const baked = instance.baked;
    const templateRefs = templateReferenceNodesOf(baked);
    if (templateRefs.length === 0) return;
    const nodes: Object3D[] = changedNodes ? [...changedNodes] : [];
    for (const t of changedNodes ? [] : templateRefs) {
      const node = instance.nodeOf.get(t);
      if (node) nodes.push(node);
    }
    for (const node of nodes) this._socketReferences.set(node, assetReferenceIdentityKey(node.userData.realvirtual?.AssetReference));
    const parent: NestedScanParent = {
      node: instance.root,
      id: spec.id,
      occurrence: spec.occurrence ?? spec.id,
      chain: spec.chain ?? this._documentChain(),
      depth: spec.depth ?? 0,
      chainState: spec.chainState,
      paramDepth: spec.paramDepth ?? (parametricRequestsOf(spec.overrides).length > 0 ? 1 : 0),
      paramRoot: spec.paramRoot ?? spec.id,
    };
    // A re-materialised OUTERMOST placement starts its child budget afresh.
    if (spec.nestedOf === undefined && !changedNodes) this._paramTree.delete(spec.id);
    // plan-780 2.1: scope of this content; a live drop / copy reads it off the bake key.
    const scope: DocumentScope = spec.scope !== undefined ? spec.scope : contentScopeOf(baked.assetId, null);
    const { entries, refused } = collectNestedReferences(parent, {
      parentKey: baked.assetId,
      parentUrl: baked.url,
      parentState: baked.signatureState,
      keyOf: (ref) => this.keyOf(ref, scope),
      nodes,
      scope,
      enabledOf: entry => !this._switch.skipDisabled(entry),
    });
    // plan-650 Phase 5b: the aggregated child budget of the placement tree.
    const budgeted: DeferredPlacementEntry[] = [];
    for (const e of entries) {
      if (this._switch.skipDisabled(e)) continue;
      if (!this._reserveParametric(e)) {
        refused.push({ reason: 'parametric-budget', node: e.node, label: e.label, ref: e.ref,
          assetKey: this.keyOf(e.ref, e.scope ?? null), chain: e.chain ?? [], depth: e.depth ?? 0 });
        continue;
      }
      budgeted.push(e);
    }
    for (const r of refused) {
      const seg = identityIdOf(r.node);
      if (seg) this._flushRouted(childOccurrence(parent.occurrence, seg), 'placement-refused');
      try { this._deps.onNestedRefused?.(r); } catch (err) {
        console.warn(`[PlacementInstancer] onNestedRefused failed: ${err}`);
      }
    }
    const cap = this.maxPlacementsPerLoad;
    const accepted: DeferredPlacementEntry[] = [];
    let capped = 0;
    for (const e of budgeted) {
      if (this._total + accepted.length >= cap) {
        this._flushRouted(e.occurrence, 'placement-cap');
        capped++;
        this._capRefused++;
        if (this._capNodes.length < PLACEMENT_CAP_REPORTED_NODES) this._capNodes.push(e.node);
        continue;
      }
      accepted.push(e);
    }
    if (capped > 0) {
      try { this._deps.onCapReached?.({ cap, refused: this._capRefused, nodes: [...this._capNodes] }); } catch (err) {
        console.warn(`[PlacementInstancer] onCapReached failed: ${err}`);
      }
    }
    if (accepted.length === 0) return;
    for (const e of accepted) markDeferredPlacement(e.node, e.occurrence);
    const nestedHooks: DeferredPlacementHooks | undefined = hooks
      ? { resolveUrl: hooks.resolveUrl, isLive: hooks.isLive, synthetic: hooks.synthetic, ...(hooks.synthetic ? { missing: hooks.missing } : {}) }
      : undefined;
    this.materializeDeferred(accepted, nestedHooks);
  }

  _reserveParametric(entry: DeferredPlacementEntry): boolean {
    if (entry.nestedOf === undefined || entry.paramRoot === undefined || !isParametricReferenceNode(entry.node)) return true;
    const tally = this._paramTreeOf(entry.paramRoot);
    if (tally.placements >= this.maxParametricTreePlacements && !this._switch.hasReservation(entry)) return false;
    this._switch.reservePlacement(entry, tally);
    return true;
  }

  _reportNestedRefusal(entry: DeferredPlacementEntry, reason: NestedRefusalReason = 'parametric-budget'): void {
    try {
      this._deps.onNestedRefused?.({ reason, node: entry.node, label: entry.label, ref: entry.ref,
        assetKey: this.keyOf(entry.ref, entry.scope ?? null), chain: entry.chain ?? [], depth: entry.depth ?? 0 });
    } catch (err) {
      console.warn(`[PlacementInstancer] onNestedRefused failed: ${err}`);
    }
    // plan-769 F13: what outer placements routed into this occurrence has no target now.
    this._flushRouted(entry.occurrence, 'placement-refused');
  }

  private _paramTreeOf(root: string): { placements: number; vertices: number } {
    let t = this._paramTree.get(root);
    if (!t) { t = { placements: 0, vertices: 0 }; this._paramTree.set(root, t); }
    return t;
  }

  /**
   * plan-650 Phase 5b: charge a nested child family's baked vertices to its
   * placement tree. Over {@link maxParametricTreeVertices} -> refused as
   * `parametric-budget` (the host draws the hole), nothing is materialised.
   */
  private _chargeParametricVertices(entry: DeferredPlacementEntry, baked: BakedAsset): boolean {
    if (entry.nestedOf === undefined || entry.paramRoot === undefined || !isParametricReferenceNode(entry.node)) return true;
    const tally = this._paramTreeOf(entry.paramRoot);
    if (tally.vertices - this._switch.reservedVertices(entry) + baked.vertices > this.maxParametricTreeVertices) {
      this._reportNestedRefusal(entry);
      return false;
    }
    this._switch.reserveVertices(entry, tally, baked.vertices);
    return true;
  }

  /** The chain a document-level placement starts from: the document's own key (F13). */
  // ── Re-resolve (plan-778 F8) ─────────────────────────────────────────

  /**
   * A deferred placement fell into its placeholder. Remember it — with the
   * library source that answered for it at that moment (null = none) — so a
   * later change of the library registry can bring it back without a reload:
   * Grant, Locate, a retry, a library that simply finished loading late.
   * Only references with an identity are kept (a bare url never changes
   * with the registry).
   */
  private _recordUnresolved(entry: DeferredPlacementEntry, hooks: DeferredPlacementHooks | undefined): void {
    if (!entry.ref.catalogId) return;
    this._deferredEntries.set(entry.node, entry);
    this._unresolved.set(entry.id, { entry, hooks, generation: this._generation, source: this._registrySourceOf(entry) });
    if (!this._unsubSources) {
      this._unsubSources = subscribeLibrarySources(() => this._reresolveUnresolved());
    }
  }

  /**
   * The registry answer for an entry as a key (null = none), never source
   * identity — providers rebuild sources per notify (review C5). Scope-aware
   * (plan-780 R1), so a pending library brings the placement back on settle.
   */
  private _registrySourceOf(entry: DeferredPlacementEntry): string | null {
    // A re-check from the registry subscription: never a demand (plan-2535 review #1).
    const r = resolveDocumentRef(entry.ref, entry.scope ?? null, { demand: false });
    if (!('hit' in r)) return null;
    const { providerId, source } = r.hit.registered;
    return `${providerId}|${source.id}|${source.loaded}|${source.error ?? ''}`;
  }

  /**
   * The registry changed: every remembered placeholder whose reference now has
   * a DIFFERENT answering source than when it failed (a qualified one: its own
   * library turned ready; a legacy one: any source that now owns the id) is
   * queued again. Its placeholder is removed first, the host is told
   * ({@link PlacementInstancerDeps.onReresolve}) and the node re-marked as
   * deferred — then it runs the one materialise order like a reload would.
   * Nothing negative is cached anywhere on that path.
   */
  private _reresolveUnresolved(): void {
    if (this._unresolved.size === 0) return;
    const byHooks = new Map<DeferredPlacementHooks | undefined, DeferredPlacementEntry[]>();
    for (const [id, u] of [...this._unresolved]) {
      if (u.generation !== this._generation) { this._unresolved.delete(id); continue; }
      if (placementSwitchRefusal(u.entry.node) || this._switch.skipDisabled(u.entry)) {
        this._unresolved.delete(id);
        this._switch.uncount(u.entry);
        clearPlacementPlaceholders(u.entry.node);
        continue;
      }
      const now = this._registrySourceOf(u.entry);
      if (!now || now === u.source) continue;
      const node = u.entry.node;
      const isLive = u.hooks?.isLive ?? this._deps.isLive;
      this._unresolved.delete(id);
      if (isLive && !isLive(node)) continue;
      if (this._materializing.has(id)) continue;
      clearPlacementPlaceholders(node);
      try { this._deps.onReresolve?.(u.entry); } catch (err) {
        console.warn(`[PlacementInstancer] onReresolve of "${u.entry.label}" failed: ${err}`);
      }
      markDeferredPlacement(node, u.entry.occurrence);
      // It was counted once already; `materializeDeferred` counts it again.
      this._total = Math.max(0, this._total - 1);
      const list = byHooks.get(u.hooks);
      if (list) list.push(u.entry); else byHooks.set(u.hooks, [u.entry]);
    }
    for (const [hooks, entries] of byHooks) this.materializeDeferred(entries, hooks);
    if (this._unresolved.size === 0) this._clearUnresolved();
  }

  _clearUnresolved(): void {
    this._unresolved.clear();
    this._unsubSources?.();
    this._unsubSources = null;
  }

  /** Placeholders waiting for a library source (diagnostics, tests). */
  get unresolvedCount(): number { return this._unresolved.size; }

  // ── Source lost (plan-778 Decision D, the reverse of the re-resolve) ──

  /**
   * plan-778 Decision D for a placement that did NOT come through
   * {@link materializeDeferred} — a live drop, a copy, a snap place, an undo
   * restore, MCP `layout.place`: the host hands in its standing qualified
   * placement (`entry.node` = the placement root, `entry.ref` with the stored
   * qualifier) together with the hooks a reloaded one of it would get, and from
   * then on it is treated exactly like a reloaded one: source gone →
   * `lost` + placeholder (`missing`) + remembered as unresolved; source back →
   * re-resolved in place through `register`.
   *
   * Idempotent per (id, instance), a no-op for a legacy reference, a root
   * without an instance or one still materialising. A placement whose source
   * is ALREADY gone when it is handed in is unseated right away — the host may
   * call this from its own registry listener, in either order with the
   * instancer's.
   */
  watchQualified(entry: DeferredPlacementEntry, hooks?: DeferredPlacementHooks): void {
    if (!isQualifiedRef(entry.ref) || this._materializing.has(entry.id)) return;
    const instance = this.instanceOf(entry.node);
    if (!instance) return;
    if (this._liveQualified.get(entry.id)?.instance === instance) return;
    this._trackLiveQualified(entry, hooks, instance, false);
    this._unseatLostQualified();
  }

  /** True while the qualified placement `id` is watched for its source going away (diagnostics, tests). */
  isWatchingQualified(id: string): boolean {
    return this._liveQualified.has(id);
  }

  private _trackLiveQualified(
    entry: DeferredPlacementEntry,
    hooks: DeferredPlacementHooks | undefined,
    instance: PlacementInstance,
    counted = true,
  ): void {
    // Live drops need the same loaded switch snapshot as deferred references.
    this._switch.remember(entry, hooks);
    this._liveQualified.set(entry.id, { entry, hooks, generation: this._generation, instance, counted });
    this._unsubLive ??= subscribeLibrarySources(() => this._unseatLostQualified());
  }

  _stopLiveWatch(): void {
    this._unsubLive?.();
    this._unsubLive = null;
  }

  /**
   * The registry changed: every live qualified placement whose OWN source no
   * longer answers for it (unregistered, locked, unknown, error — or the
   * document is gone from a ready source) falls back into its placeholder: the
   * host undoes its registration, the instance is released, the reference node
   * stays and gets the same "Missing: <doc> from library <label>" placeholder
   * a reload would draw, and the placement is remembered as unresolved so the
   * source coming back (re-attach, Grant) restores it. A source that is merely
   * PENDING (a project switch re-reading it) is not lost — the instance stands.
   */
  private _unseatLostQualified(): void {
    if (this._liveQualified.size === 0) return;
    for (const [id, live] of [...this._liveQualified]) {
      if (live.generation !== this._generation) { this._liveQualified.delete(id); continue; }
      const ref = live.entry.ref;
      const qualifier = { assetId: ref.catalogId, providerId: ref.providerId, sourceId: ref.sourceId };
      if (findQualifiedOrigin(qualifier)) continue;
      if (qualifiedSourceState(qualifier) === 'pending') continue;
      this._liveQualified.delete(id);
      const node = live.entry.node;
      const isLive = live.hooks?.isLive ?? this._deps.isLive;
      if (isLive && !isLive(node)) continue;
      if (this._materializing.has(id)) continue;
      const lost = live.hooks?.lost ?? this._deps.lostDefault;
      try { lost?.(live.entry, live.instance); } catch (err) {
        console.warn(`[PlacementInstancer] lost() of "${live.entry.label}" failed: ${err}`);
      }
      // The host's teardown may already have released the instance; the call is a no-op then.
      this.release(node);
      for (const child of [...node.children]) {
        if (isMissingReferencePlaceholder(child)) continue;
        node.remove(child);
      }
      // A reloaded placement leaves the materialised count; a live one was never in
      // the load's counters and joins them as missing (the re-resolve counts it as
      // a deferred placement from here on).
      this._switch.unseated(live.entry);
      if (live.counted) this._materialized = Math.max(0, this._materialized - 1);
      else this._total++;
      const missing = live.hooks?.missing ?? this._deps.missingDefault;
      const reason = new Error(`library "${ref.sourceId}" is no longer available`);
      try { missing?.(live.entry, reason); } catch (err) {
        console.warn(`[PlacementInstancer] missing() of "${live.entry.label}" failed: ${err}`);
      }
      this._recordUnresolved(live.entry, live.hooks);
    }
    if (this._liveQualified.size === 0) this._stopLiveWatch();
  }

  private _documentChain(): readonly string[] {
    return this._documentKey ? [this._documentKey] : [];
  }

  // ── Lifecycle ───────────────────────────────────────────────────────

  /**
   * Document change (viewer `clearModel`): abandon the queue, release the
   * instances this instancer owns (no-planner path — the planner releases its
   * own), THEN retire the document's bakes and drop the decoded masters. The
   * blob cache underneath keeps the bytes.
   */
  clearDocument(opts?: {
    /**
     * plan-774 F6: keep the document's BAKED assets for the next load
     * (`ModelCache.releaseDocument({ keepBaked: true })`) — instances are
     * released as always, decoded masters and in-flight work are dropped as
     * always. The next load that settles retires what it did not claim
     * (`ModelCache.retireKept`). Default false = every bake retired (today).
     */
    keepBaked?: boolean;
    /**
     * plan-774 F6, descend: the next load is a CHILD of a document that comes
     * back (Back) — its settle must not close the kept window, or the parent's
     * other assets would be gone when Back reloads it. The window then stays
     * open until a load cleared WITHOUT `holdKept` settles, or a clear without
     * `keepBaked` retires everything. Ignored without `keepBaked`.
     */
    holdKept?: boolean;
    /**
     * The roots of the document being dropped (the viewer's model roots).
     * Every bake instance under them is released HERE, whoever registered it —
     * this instancer (`_ownedRoots`), a host hook (`DeferredPlacementHooks.register`,
     * the layout planner's records) or a live drop. Keep = ASSETS, never
     * instances: an instance left registered would hang in a detached tree
     * until its host happened to release it, and would make a kept asset look
     * claimed to the next load's `retireKept`.
     */
    documentRoots?: Iterable<Object3D>;
  }): void {
    this._generation++;
    this._documentAbort.abort();
    this._documentAbort = new AbortController();
    for (const resolve of this._idleWaiters.splice(0)) resolve();
    // A load that still owed its settle notification — sealed and pending, or
    // overtaken before the viewer could seal it — ends HERE, as aborted. A
    // settled load owes nothing: one notification per load, never two.
    const owed = this._loadOpen || this._materializing.size > 0;
    this._materializing.clear();
    this._queue = Promise.resolve();
    this._loadOpen = false;
    if (owed) this._emitSettled(true);
    // A kept window whose load never sealed (overtaken inside `loadModel`) ends
    // here as well — BEFORE the release below, so what that load claimed counts
    // as claimed and is kept again by this clear (aborted loads included).
    this._endKeptWindow();
    this._total = 0;
    this._materialized = 0;
    this._capRefused = 0;
    this._capNodes.length = 0;
    this._paramTree.clear();
    this._documentKey = null;
    this._refSource = null; // A1/A6: the scene is gone; the next load arms its own
    this._switch.clear();
    // 'unloaded': the document is gone, its overrides with it — nothing to report.
    this._routed.clear();
    this._afterCarry.clear();
    this._instanceByOcc.clear();
    this._deferredEntries.clear();
    this._clearUnresolved();
    this._liveQualified.clear();
    this._stopLiveWatch();
    this._notifyIdle();
    const registry = this.bakeRegistry;
    // Nested instances go with their owner (F4); a nested root owned here as
    // well is released by the first pass and a no-op for the second.
    for (const root of this._ownedRoots) registry.releaseSubtree(root);
    this._ownedRoots.clear();
    // …and every other instance of the dropped document (host-registered
    // placements included) — BEFORE the release below decides which assets are
    // kept, and before the viewer's subtree dispose walks those roots.
    if (opts?.documentRoots) for (const root of opts.documentRoots) registry.releaseSubtree(root);
    const keepBaked = opts?.keepBaked === true;
    if (!this._borrowedCache) this._cache?.releaseDocument({ keepBaked });
    this._keptWindow = keepBaked && this._cache !== null && !this._borrowedCache ? (opts?.holdKept === true ? 'held' : 'open') : 'none';
  }

  /**
   * Close the kept window (plan-774 F6) at the settle of the load that followed
   * a `clearDocument({ keepBaked: true })` — settled or aborted — unless that
   * clear held it (descend). Retires the kept assets this load did not claim.
   */
  /**
   * plan-774 review fix E7: end an OPEN kept window now — for a load that
   * failed (it never seals, so `_emitSettled` would never close it). Retires
   * the kept assets nothing claimed. A held window (descend) and no window are
   * left alone.
   */
  endKeptWindow(): void {
    this._endKeptWindow();
  }

  private _endKeptWindow(): void {
    if (this._keptWindow !== 'open') return;
    this._keptWindow = 'none';
    this._cache?.retireKept();
  }

  /** Terminal teardown — call AFTER every placement released its instance. */
  dispose(): void {
    this.clearDocument();
    if (!this._borrowedCache) this._cache?.dispose();
    this._cache = null;
  }
}

function markLayoutObject(node: Object3D): void {
  node.userData._layoutObject = true;
}

function boundsVolume(node: Object3D): number {
  const b = getAssetReference(node)?.bounds;
  if (!b) return Number.POSITIVE_INFINITY;
  return (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) * (b.max[2] - b.min[2]);
}

/** Component types of a baked asset's template, cached per asset (plan-652 Phase 3). */
const assetTypes = new WeakMap<BakedAsset, readonly string[]>();
function componentTypesOf(baked: BakedAsset): readonly string[] {
  let types = assetTypes.get(baked);
  if (!types) {
    const set = collectComponentTypes(baked.template);
    // Logic-node templates may live outside the template graph (in-place bake).
    for (const logic of baked.logicNodes) for (const t of collectComponentTypes(logic.template)) set.add(t);
    types = [...set];
    assetTypes.set(baked, types);
  }
  return types;
}
