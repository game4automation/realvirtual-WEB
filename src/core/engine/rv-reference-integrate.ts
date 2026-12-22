// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-integrate.ts — the core of "integrate a reference" on the tree (plan-2492
 * Phase 1 step 2a, replaces the provisional insert function of the spike).
 *
 * Integrating turns a placement (a reference node `p`) into own content of the document: the
 * content of the library part hangs under `p` with ids DERIVED from `p` and the source id
 * (`integratedNodeId`, node-identity rule 6), the part's own references follow, the
 * placement's overrides are folded into the component values (rule 9), the original binding
 * stays as an archive (`IntegratedReference`, text only — no reference visitor reads into it).
 *
 * It edits only the tree that is about to be exported as bytes (contract-bake-picking 1, 2):
 * the live scene is rebuilt from those bytes by the one recipe. Nothing here reads a viewer.
 *
 * ## The root rule
 * A non-mesh root with an id merges into `p` (`RootMerges: true`). This includes a neutral
 * wrapper carrying the removed file scene's id. Its transformed child gets a derived id.
 * A wrapper without an id dissolves and a mesh root stays as a child with a derived id.
 * Both cases record `RootMerges: false`.
 *
 * Source files and their identities are captured in the payload before the op is queued.
 * All work happens on private copies; a refusal commits nothing to the document.
 */
import type { Mesh, Object3D } from 'three';
import {
  RV_ASSET_OVERRIDES_KEY, RV_ASSET_REFERENCE_KEY, RV_PLACEMENT_META_KEY, getAssetOverrides, getAssetReference, getPlacementMeta,
  type AssetOverrides,
} from './rv-asset-reference';
import { getCapabilities } from './rv-component-registry';
import { identityIdOf } from './rv-decode-identity';
import { INSTANCE_SCOPE_TYPE } from './rv-instance-scope';
import { occurrenceSegments, parseNodeAddress, setNodeId } from './rv-node-id';
import { visitReferences } from './rv-node-path-rewrite.mjs';
import { pivotToFloorCenter } from './rv-placement-pivot';
import {
  baselineFingerprint, decodeSourceIds, encodeBaseline, encodeBinding, encodeSourceIds, reconcileSourceIdLists,
  type IntegratedReference, type IntegratedSources,
} from './rv-integrated-reference';
import { foldOverrides, type FoldResult } from './rv-reference-integrate-overrides';
import {
  buildForwardMap, deriveLevelIds, integrationSourceAddress, type IntegrateContext, type IntegrateLevel,
} from './rv-reference-integrate-map';
import { takeIntegrationSignalLinks, relocateIntegrationSignalLinks } from './rv-reference-integrate-signals';
import { shareWithEarlierOccurrences } from './rv-reference-integrate-share';
import { archiveOf, archivedLevel, rebaseArchive } from './rv-reference-integrate-archives';
import { IntegrationPlanError, integrationNodes, planIntegration, type IntegrationPlan } from './rv-reference-integrate-plan';
import { IntegrationSourceError, integrationSourceOf, migrateIntegrationReferences, qualifyIntegrationReferences, type IntegrationFinding, type IntegrationSource } from './rv-reference-integrate-source';
import type { DocumentScope } from '../library/library-origin';
import { IntegrationRefusal } from './rv-reference-integrate-refusals';

export const INTEGRATED_REFERENCE_TYPE = 'IntegratedReference';

/** A refusal: the tree is unchanged when this is thrown. */
export class ReferenceIntegrateError extends Error {
  constructor(readonly placementId: string, why: string, readonly code = 'reference-integrate-refused') {
    super(`Reference ${placementId} cannot be integrated: ${why}`);
    this.name = 'ReferenceIntegrateError';
  }
}

export interface IntegrateOneInput {
  /** The document tree the reference node hangs in (earlier occurrences of the same source are found here). */
  root: Object3D;
  /** The reference node `p`. */
  placement: Object3D;
  /** The effective source tree of the placement. NOT modified: one decode serves several placements. */
  payload: Object3D;
  /** sha256 of the library bytes the content comes from. Required: the archive is keyed by it. */
  sourceSha256: string;
  /** sha256 of the integration payload (2a: what the caller hands in, may be empty). */
  payloadSha256: string;
  integratedAt: string;
  /** Integrate the captured inner source files as part of the same operation. */
  recursive: boolean;
  /** Absent: metadata captured on `payload`, or its original decode identity. */
  source?: IntegrationSource;
  documentScope?: DocumentScope;
  /** Which root components travel with the placement root; default: the component registry. */
  carriesToRoot?: (componentKey: string) => boolean;
}

export interface IntegrateOneResult {
  placementId: string;
  /** false for an id-less wrapper or a mesh root. */
  rootMergesWithPlacement: boolean;
  /** The source id list as archived: real source ids only. */
  sourceIds: string[];
  /** `IntegratedSources` entry of this source: `{ [SourceSha256]: text }`. */
  sources: IntegratedSources;
  /** The level the map functions work on. */
  level: IntegrateLevel;
  /** Overrides that found no target (kept in the archive as written). */
  orphanedOverrides: FoldResult['orphaned'];
  /** Reference values that name nothing the part (or the placement) holds, left as written. */
  unresolvedReferences: string[];
  /** Only source-file values participate in the cross-file collision check. */
  unresolvedSourceReferences: string[];
  unresolvedOverrideReferences: string[];
  /** Legacy counter: every visited path is now an address or an explicit unresolvedPath. */
  unconvertedPathReferences: number;
  referenceFindings: IntegrationFinding[];
  /** Components of the content root the placement did not carry (not copied). */
  rootComponentsNotCarried: string[];
  /** Nodes of the part without identity (they get none: nothing is guessed). */
  unidentifiedNodes: number;
  /** Source ids that stood twice in the part (the second node gets no id). */
  duplicateSourceIds: string[];
  sharedGeometries: number;
  sharedMaterials: number;
}

type Rv = Record<string, unknown>;
const extrasOf = (n: Object3D): Rv | undefined => {
  const rv = (n.userData as Record<string, unknown> | undefined)?.realvirtual;
  return rv && typeof rv === 'object' && !Array.isArray(rv) ? rv as Rv : undefined;
};
const isPlain = (v: unknown): v is Rv => !!v && typeof v === 'object' && !Array.isArray(v);

function isOpeningReference(n: Object3D): boolean {
  const ref = extrasOf(n)?.[RV_ASSET_REFERENCE_KEY];
  return isPlain(ref) && ref.embedded !== true;
}

const round = (v: number): number => Math.round(v * 1e6) / 1e6;
const FINGERPRINT_EXCLUDED = new Set(['NodeId', INTEGRATED_REFERENCE_TYPE, INSTANCE_SCOPE_TYPE]);

/**
 * The fingerprint of one integrated node (8 hex): canonical component values without the
 * markers of the integration itself, the local transform (a merged root has the identity,
 * its transform belongs to the document), the SOURCE id of the parent (node-identity Gate
 * round 2, rule 6: a copy keeps it, a re-parenting shows). The ONE function the later
 * change comparison (plan-2494) must use.
 */
export function integratedNodeFingerprint(
  node: Object3D, parentSourceId: string | null, mergedRoot: boolean, toSourceForm?: (address: string) => string,
): string {
  const components: Rv = {};
  const rv = extrasOf(node) ?? {};
  for (const key of Object.keys(rv)) if (!FINGERPRINT_EXCLUDED.has(key) && !key.startsWith('_')) components[key] = rv[key];
  if (toSourceForm) {
    // Derived ids are deliberately NOT an input: an address into the content is taken back to the form
    // it had in the part, so two occurrences (and a copy) of one part fingerprint alike.
    const copy = JSON.parse(JSON.stringify(components)) as Rv;
    visitReferences(copy, (ref) => {
      if (ref.form !== 'address' || typeof ref.address !== 'string') return;
      const back = toSourceForm(ref.address);
      if (back !== ref.address) ref.set({ ...(ref.value as Record<string, unknown>), address: back });
    });
    return baselineFingerprint({ components: copy, localTransform: localOf(node, mergedRoot), parentSourceId });
  }
  return baselineFingerprint({ components, localTransform: localOf(node, mergedRoot), parentSourceId });
}

function localOf(node: Object3D, mergedRoot: boolean): number[] {
  return mergedRoot ? [0, 0, 0, 0, 0, 0, 1, 1, 1, 1] : [
    node.position.x, node.position.y, node.position.z,
    node.quaternion.x, node.quaternion.y, node.quaternion.z, node.quaternion.w,
    node.scale.x, node.scale.y, node.scale.z,
  ].map(round);
}

/** All nodes of `root` that carry an `IntegratedReference` of the source `sourceSha256`, `except` left out. */
function earlierOccurrences(root: Object3D, sourceSha256: string, except: Object3D): Object3D[] {
  const out: Object3D[] = [];
  root.traverse((n) => {
    if (n === except) return;
    const ir = extrasOf(n)?.[INTEGRATED_REFERENCE_TYPE];
    if (isPlain(ir) && ir.SourceSha256 === sourceSha256) out.push(n);
  });
  return out;
}

function refuse(input: IntegrateOneInput, placementId: string): void {
  const rv = extrasOf(input.placement);
  const fail = (code: string, why: string): never => { throw new ReferenceIntegrateError(placementId, why, code); };
  if (!input.sourceSha256) fail('integration-source-hash-missing', 'The source file fingerprint is missing. Reload the document and try again.');
  if (!rv || !(RV_ASSET_REFERENCE_KEY in rv)) fail('integration-not-reference', 'The node is not a connected reference. Select a reference placement.');
  if (getAssetReference(input.placement)?.embedded) fail('integration-already-embedded', 'The placement already contains its source content. Keep it or reconnect it before integrating.');
  if (getAssetReference(input.placement)?.enabled === false) throw new IntegrationRefusal('integration-disabled-reference', input.placement.name);
  const overrides = getAssetOverrides(input.placement);
  const paramOverride = Object.values(overrides?.byAddress ?? {}).some((p) => 'ParametricComponent' in p)
    || Object.values(overrides?.legacyByPath ?? {}).some((p) => 'ParametricComponent' in p);
  if (paramOverride) fail('parametric-reference', 'A parametric placement cannot be integrated. Keep it connected to its source.');
  input.payload.traverse((n) => {
    const x = extrasOf(n);
    if (!x) return;
    if (isPlain(x.ParametricComponent)) fail('parametric-reference', 'The part is parametric and cannot be integrated. Keep it connected to its source.');
  });
}

/** Both the bake and the recursive core merge lists by source, never by placement. */
export function mergedSourceIds(
  sha: string, existing: string | undefined, incoming: string, rootId: string | undefined, tree?: Object3D,
): string {
  if (existing === undefined || existing === incoming) return incoming;
  const conflict = () => new IntegrationPlanError('integration-source-list-conflict',
    `This document integrated an earlier version of part ${sha.slice(0, 8)} with different node ids. Restore the earlier integration or reopen the part before integrating it again.`);
  // Reverse replay across bakes: only a saved merged occurrence of this exact
  // source establishes that its first archived id is the placement root.
  if (!rootId && tree && earlierOccurrences(tree, sha, tree).some(n => archiveOf(n)?.RootMerges === true)) {
    try { rootId = decodeSourceIds(existing)[0]; }
    catch { throw conflict(); }
  }
  const merged = reconcileSourceIdLists(existing, incoming, rootId ?? null);
  if (merged === null) throw conflict();
  return merged;
}

/**
 * Integrate the placement `input.placement` in place. Throws {@link ReferenceIntegrateError}
 * BEFORE any change when the placement cannot be integrated.
 */
export function integrateReferenceNode(input: IntegrateOneInput, sourceRoots = new Map<string, string>()): IntegrateOneResult {
  const placementId = identityIdOf(input.placement);
  if (!placementId) throw new ReferenceIntegrateError('(no id)', 'The reference has no stable identity. Save and reopen the document.', 'reference-no-identity');
  try {
    const source = input.source ?? integrationSourceOf(input.payload);
    if (source.tree !== input.payload) throw new IntegrationSourceError('integration-source-mismatch', 'The source metadata belongs to another part. Reload the document.');
    const plan = planIntegration(source, input.recursive);
    // The reference is a leaf. A legacy inline tree is discarded, just as on load.
    const staged = input.placement.clone(false);
    setNodeId(staged, placementId);
    const result = integratePlanned({ ...input, placement: staged }, plan, sourceRoots);
    const heads = new Set([...integrationNodes(input.root), ...integrationNodes(staged)].map(identityIdOf));
    for (const address of result.unresolvedSourceReferences) {
      const { occurrence, nodeId } = parseNodeAddress(address);
      if (heads.has(occurrenceSegments(occurrence)[0] ?? nodeId)) throw new IntegrationPlanError('integration-reference-collision',
        `unresolved source address "${address}" would bind to another node after integration; the original placement was kept.`);
    }
    // Outer overrides and SignalLinks moves happen after the inner integrations;
    // refresh their fresh baselines only after BOTH, before committing the staged
    // tree. plan.inner excludes carried, older archives: those keep their baseline.
    refreshInnerBaselines(staged, plan, input.recursive);
    archivedLevel(staged, result.sources);
    input.placement.userData = staged.userData;
    input.placement.visible = staged.visible;
    input.placement.clear();
    for (const child of [...staged.children]) input.placement.add(child);
    return result;
  } catch (error) {
    if (error instanceof ReferenceIntegrateError) throw error;
    if (!(error instanceof IntegrationPlanError || error instanceof IntegrationSourceError)) throw error;
    throw new ReferenceIntegrateError(placementId,
      `placement "${input.placement.name}" of part "${input.payload.name || getAssetReference(input.placement)?.assetId}" — ${error instanceof Error ? error.message : String(error)}`,
      error.code);
  }
}

function integratePlanned(input: IntegrateOneInput, plan: IntegrationPlan, sourceRoots: Map<string, string>): IntegrateOneResult {
  const p = input.placement;
  const placementId = identityIdOf(p);
  if (!placementId) throw new ReferenceIntegrateError('(no id)', 'The reference has no stable identity. Save and reopen the document.', 'reference-no-identity');
  refuse(input, placementId);
  const carries = input.carriesToRoot ?? ((key: string) => getCapabilities(key).carriesToPlacementRoot);

  // ── the structure of the part (read only) ──────────────────────────────
  const payload = input.payload;
  const srcNodes = integrationNodes(payload);
  const rootId = identityIdOf(payload);
  const dissolve = !(payload as Mesh).isMesh; // a root that draws cannot merge into a plain node
  const merges = dissolve && !!rootId;
  const seen = new Set<string>();
  const noId = new Set<Object3D>();
  const duplicateSourceIds: string[] = [];
  const idList: string[] = [];
  let unidentifiedNodes = 0;
  for (const s of srcNodes) {
    const id = identityIdOf(s);
    if (!id) { if (s !== payload || !dissolve) unidentifiedNodes++; noId.add(s); continue; }
    if (seen.has(id)) { duplicateSourceIds.push(id); noId.add(s); continue; }
    seen.add(id);
    idList.push(id);
  }
  const level = plan.level;
  const derived = deriveLevelIds(placementId, level);
  const fwd = buildForwardMap({ placementId, recursive: input.recursive, content: level });

  // ── a private copy of the content (geometry and materials stay shared with the part) ──
  const content = payload.clone(true);
  const referenceFindings = migrateIntegrationReferences(payload, content, plan.source.identity);
  const dstNodes = integrationNodes(content);
  // Match materialize(): pivot the owned content while opening references are still empty,
  // then populate them. Their placement nodes are shifted, their geometry is not measured.
  for (const node of dstNodes) if (isOpeningReference(node)) node.clear();
  const hadPlacementMeta = RV_PLACEMENT_META_KEY in (extrasOf(p) ?? {});
  const wasHidden = getPlacementMeta(p)?.visible === false;
  if (hadPlacementMeta) pivotToFloorCenter(content);
  const unconvertedPathReferences = 0;
  const unresolvedInPart: string[] = [];
  for (let i = 0; i < srcNodes.length; i++) {
    const s = srcNodes[i]!;
    const t = dstNodes[i]!;
    const ud = t.userData as Record<string, unknown>;
    for (const key of Object.keys(ud)) if (key.startsWith('_')) delete ud[key]; // runtime stamps are not content
    const rv = extrasOf(t);
    if (rv) delete rv.NodeId;
    const sid = identityIdOf(s);
    if (sid && !noId.has(s)) setNodeId(t, derived.get(sid)!);
    const own = extrasOf(t);
    if (!own) continue;
    // Archive handling is explicit, outside every active-reference visitor.
    rebaseArchive(s, t, plan.source.sources, fwd, plan.source.scope, input.documentScope ?? null, sourceRoots);
    visitReferences(own, (ref) => {
      if (ref.form !== 'address' || typeof ref.address !== 'string') return;
      const mapped = fwd.contentRelative(ref.address);
      if (mapped.unresolved) { unresolvedInPart.push(ref.address); return; }
      if (mapped.address !== ref.address) ref.set({ ...(ref.value as Record<string, unknown>), address: mapped.address });
    });
    qualifyIntegrationReferences(own, plan.source.scope, input.documentScope ?? null);
    if (isOpeningReference(t)) t.clear();
  }

  const sourceLinks = takeIntegrationSignalLinks(dstNodes);

  // Inner files keep their own identity/scope. Overrides on these placement nodes have
  // already followed the containing file's map and are never qualified as child values.
  // A later payload in this bake can still have an id-less wrapper. Keep the
  // known root per source across siblings and levels, never the outer part's id.
  const sha = input.sourceSha256;
  if (rootId) sourceRoots.set(sha, rootId);
  const sources: IntegratedSources = { ...plan.sources };
  sources[sha] = mergedSourceIds(sha, sources[sha], encodeSourceIds(idList), sourceRoots.get(sha));
  const nestedResults: IntegrateOneResult[] = [];
  for (const [sid, childPlan] of plan.inner) {
    const at = dstNodes[srcNodes.findIndex(node => identityIdOf(node) === sid)]!;
    const nested = integratePlanned({
      ...input, placement: at, payload: childPlan.source.tree, source: childPlan.source,
      sourceSha256: childPlan.source.sourceSha256, recursive: true,
    }, childPlan, sourceRoots);
    for (const [sha, text] of Object.entries(nested.sources)) {
      sources[sha] = mergedSourceIds(sha, sources[sha], text, sourceRoots.get(sha));
    }
    nestedResults.push(nested);
  }

  // ── the archive, from the binding AS WRITTEN (before anything is removed) ──
  const rvp = (p.userData.realvirtual ??= {}) as Rv;
  const reference = rvp[RV_ASSET_REFERENCE_KEY];
  const binding = encodeBinding({
    reference, overrides: rvp[RV_ASSET_OVERRIDES_KEY], placement: rvp[RV_PLACEMENT_META_KEY],
  });
  const overrides: AssetOverrides | null = getAssetOverrides(p);
  const assetId = getAssetReference(p)?.assetId ?? '';
  const mappings = getPlacementMeta(p)?.signalMappings;
  for (const [key, value] of Object.entries(rvp)) if (key !== RV_PLACEMENT_META_KEY && /^PlacementMeta_\d+$/.test(key)
    && isPlain(value) && Array.isArray(value.signalMappings) && value.signalMappings.length) {
    const mapping = value.signalMappings[0] as Record<string, unknown>;
    throw new IntegrationPlanError('integration-signal-mapping-unbindable',
      `Signal "${String(mapping.signal)}", slot "${String(mapping.slot)}" has an unsupported mapping carrier ${key}. Unbind this mapping before integrating.`);
  }

  // ── mutate: the reference becomes a plain node ──
  delete rvp[RV_ASSET_REFERENCE_KEY];
  delete rvp[RV_ASSET_OVERRIDES_KEY];
  delete rvp[RV_PLACEMENT_META_KEY];

  const placementLinks = takeIntegrationSignalLinks([p]);

  const rootComponentsNotCarried: string[] = [];
  if (dissolve) {
    const rootRv = extrasOf(content) ?? {};
    for (const key of Object.keys(rootRv)) {
      if (key === 'NodeId') continue;
      if (!carries(key)) { rootComponentsNotCarried.push(key); continue; }
      if (!(key in rvp)) rvp[key] = JSON.parse(JSON.stringify(rootRv[key]));
    }
    for (const c of [...content.children]) p.add(c);
  } else {
    p.add(content);
  }
  // A hidden placement stays hidden: the stored form of a hidden OWN node is `rv.Hidden` (the loader re-applies `.visible`).
  if (wasHidden) { rvp.Hidden = true; p.visible = false; }
  const fold = foldOverrides(p, placementId, assetId, overrides, fwd);
  if (!(INSTANCE_SCOPE_TYPE in rvp)) rvp[INSTANCE_SCOPE_TYPE] = {}; // the placement's name stays the signal prefix

  // ── baseline (the state integration left), then the archive component ──
  relocateIntegrationSignalLinks(p, fwd, sourceLinks,
    [...(mappings ?? []), ...placementLinks.flatMap(links => links.mappings)] as Array<Record<string, unknown>>);

  const archive: IntegratedReference = {
    Binding: binding,
    SourceSha256: input.sourceSha256,
    PayloadSha256: input.payloadSha256,
    IntegratedAt: input.integratedAt,
    Recursive: input.recursive,
    IdRule: 1,
    RootMerges: merges,
    Baseline: integrationBaseline(p, plan, input.recursive),
  };
  rvp[INTEGRATED_REFERENCE_TYPE] = archive as unknown as Rv;

  const shared = shareWithEarlierOccurrences(p, earlierOccurrences(input.root, input.sourceSha256, p), level);

  return {
    placementId,
    rootMergesWithPlacement: merges,
    sourceIds: idList,
    sources,
    level,
    orphanedOverrides: [...fold.orphaned, ...nestedResults.flatMap(result => result.orphanedOverrides)],
    unresolvedReferences: [...fold.unresolvedReferences, ...unresolvedInPart, ...nestedResults.flatMap(result => result.unresolvedReferences)],
    unresolvedSourceReferences: [...unresolvedInPart, ...nestedResults.flatMap(result => result.unresolvedSourceReferences)],
    unresolvedOverrideReferences: [...fold.unresolvedReferences, ...nestedResults.flatMap(result => result.unresolvedOverrideReferences)],
    unconvertedPathReferences,
    referenceFindings: [...referenceFindings, ...nestedResults.flatMap(result => result.referenceFindings)],
    rootComponentsNotCarried,
    unidentifiedNodes,
    duplicateSourceIds,
    sharedGeometries: shared.geometries,
    sharedMaterials: shared.materials,
  };
}

function integrationBaseline(placement: Object3D, plan: IntegrationPlan, recursive: boolean): string {
  const placementId = identityIdOf(placement)!;
  const { level } = plan;
  const derived = deriveLevelIds(placementId, level);
  const toSource = integrationSourceAddress({ placementId, recursive, content: level });
  const nodes = new Map<string, Object3D>();
  placement.traverse(n => { const id = identityIdOf(n); if (id && !nodes.has(id)) nodes.set(id, n); });
  const sourceNodes = new Map<string, Object3D>();
  for (const n of integrationNodes(plan.source.tree)) {
    const id = identityIdOf(n); if (id && !sourceNodes.has(id)) sourceNodes.set(id, n);
  }
  return encodeBaseline(level.sourceIds.map(sid => {
    const root = level.rootMergesWithPlacement && sid === level.contentRootSourceId;
    const source = sourceNodes.get(sid)!;
    return integratedNodeFingerprint(nodes.get(derived.get(sid)!)!, root || source === plan.source.tree || !source.parent ? null : identityIdOf(source.parent), root, toSource);
  }));
}

function refreshInnerBaselines(placement: Object3D, plan: IntegrationPlan, recursive: boolean): void {
  const derived = deriveLevelIds(identityIdOf(placement)!, plan.level);
  for (const [sid, inner] of plan.inner) {
    let node: Object3D | undefined;
    placement.traverse(n => { if (identityIdOf(n) === derived.get(sid)) node = n; });
    if (!node) throw new Error(`Integrated inner placement ${sid} is missing.`);
    refreshInnerBaselines(node, inner, recursive);
    node.userData.realvirtual.IntegratedReference.Baseline = integrationBaseline(node, inner, recursive);
  }
}

/**
 * The map context of an integrated placement, read from its archive: the carried source
 * id list (`sources`, the file's `IntegratedSources`) plus the inner reference nodes now
 * standing below `p`. The input of `buildInverseMap` — the exact way back, no library needed.
 */
export function integrationContextOf(placement: Object3D, sources: IntegratedSources): IntegrateContext {
  const placementId = identityIdOf(placement);
  const ir = extrasOf(placement)?.[INTEGRATED_REFERENCE_TYPE];
  if (!placementId || !isPlain(ir) || typeof ir.SourceSha256 !== 'string') {
    throw new Error('integrationContextOf: the node holds no IntegratedReference.');
  }
  if (typeof ir.RootMerges !== 'boolean') throw new Error('integrationContextOf: IntegratedReference.RootMerges is missing.');
  return { placementId, recursive: ir.Recursive === true, content: archivedLevel(placement, sources) };
}

