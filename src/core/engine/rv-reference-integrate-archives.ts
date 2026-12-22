// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Explicit archive handling for plan-2492, rule 10; never part of the active-reference visitor. */
import type { Object3D } from 'three';
import { identityIdOf } from './rv-decode-identity';
import { canonicalJson, decodeBaseline, decodeBinding, decodeSourceIds, type IntegratedReference, type IntegratedSources } from './rv-integrated-reference';
import { buildForwardMap, deriveLevelIds, remapBindingForCopy, type ForwardMap, type IntegrateLevel, type IntegratedInnerPart } from './rv-reference-integrate-map';
import { parseNodeAddress, occurrenceSegments } from './rv-node-id';
import { visitReferences } from './rv-node-path-rewrite.mjs';
import { IntegrationSourceError, qualifyIntegrationReferences } from './rv-reference-integrate-source';
import { sameScope, type DocumentScope } from '../library/library-origin';

function invalid(code: string, detail: string): never {
  throw new IntegrationSourceError(`integrated-archive-${code}`,
    `${detail} Open the part, restore the integrated reference there, then integrate it again.`);
}

function bindingOf(text: string): ReturnType<typeof decodeBinding> {
  try { return decodeBinding(text); }
  catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && error.message.startsWith('decodeBinding:'))) {
      invalid('binding-invalid', 'The saved reference binding is invalid.');
    }
    throw error;
  }
}

export function archiveOf(node: Object3D): IntegratedReference | undefined {
  return node.userData.realvirtual?.IntegratedReference as IntegratedReference | undefined;
}

/** The next archive roots, stopping at each file boundary. */
function childrenOf(root: Object3D): Object3D[] {
  const out: Object3D[] = [];
  const walk = (node: Object3D): void => {
    if (archiveOf(node)) { out.push(node); return; }
    const ref = node.userData.realvirtual?.AssetReference;
    if (ref && ref.embedded !== true) return;
    node.children.forEach(walk);
  };
  root.children.forEach(walk);
  return out;
}

/** Pairs of current ids and ids after moving this archive to another root, including recursive levels. */
function relocation(from: string, to: string, level: IntegrateLevel): Map<string, string> {
  const old = deriveLevelIds(from, level);
  const next = deriveLevelIds(to, level);
  const out = new Map<string, string>([[from, to]]);
  for (const sid of level.sourceIds) out.set(old.get(sid)!, next.get(sid)!);
  for (const [sid, inner] of Object.entries(level.inner ?? {})) {
    if (inner) for (const [a, b] of relocation(old.get(sid)!, next.get(sid)!, inner)) out.set(a, b);
  }
  return out;
}

/** Recover the original level from carried source lists and the current archive hierarchy. No library lookup. */
export function archivedLevel(root: Object3D, sources: IntegratedSources): IntegrateLevel {
  const ir = archiveOf(root);
  const rootId = identityIdOf(root);
  if (!ir || !rootId || ir.IdRule !== 1 || typeof ir.RootMerges !== 'boolean'
    || typeof ir.Recursive !== 'boolean' || typeof ir.Binding !== 'string' || typeof ir.SourceSha256 !== 'string'
    || typeof ir.Baseline !== 'string') invalid('invalid', 'The integrated reference archive is incomplete or has an unsupported ID rule.');
  bindingOf(ir.Binding);
  const text = sources[ir.SourceSha256];
  if (typeof text !== 'string') invalid('source-list-missing', `The source list for ${ir.SourceSha256} is missing.`);
  let sourceIds: string[];
  try { sourceIds = decodeSourceIds(text); }
  catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && error.message.startsWith('decodeSourceIds:'))) invalid('source-list-invalid', 'The saved source id list is invalid.');
    throw error;
  }
  if (!sourceIds.length || new Set(sourceIds).size !== sourceIds.length) invalid('source-list-invalid', 'The saved source id list is empty or contains duplicate ids.');
  try {
    const count = decodeBaseline(ir.Baseline).length;
    // A seeded wrapper adds the scene id first in the shared list. Only the old
    // id-less occurrence lacks its fingerprint. A mesh root keeps its full list.
    if (!ir.RootMerges && count > 0 && count + 1 === sourceIds.length) sourceIds.shift();
    if (count !== sourceIds.length) invalid('baseline-invalid', 'The saved fingerprint count disagrees with the source id list.');
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('decodeBaseline:')) invalid('baseline-invalid', 'The saved fingerprint data is invalid.');
    throw error;
  }
  const level: IntegrateLevel = {
    contentRootSourceId: ir.RootMerges ? sourceIds[0]! : '', rootMergesWithPlacement: ir.RootMerges,
    sourceIds, inner: {}, integratedInner: [],
  };
  const initial = deriveLevelIds(rootId, level);
  const byId = new Map([...initial].map(([sid, id]) => [id, sid]));
  for (const child of childrenOf(root)) {
    const childId = identityIdOf(child)!;
    const sid = byId.get(childId);
    if (!sid) invalid('root-unmapped', `Archive root ${childId} has no source id in ${rootId}.`);
    const inner = archivedLevel(child, sources);
    const atSource = relocation(childId, sid, inner);
    const members = [...atSource.values()].filter(id => id !== sid);
    const present = members.filter(id => sourceIds.includes(id)).length;
    // The archive needs OriginalReferenceIds (a per-level source-id list of opening refs) to
    // distinguish a recursively integrated root-only part from already-owned content.
    if (ir.Recursive && !members.length) invalid('occurrence-ambiguous', `The original occurrence of inner reference ${childId} cannot be recovered. Integrate without recursion.`);
    if (present && present !== members.length) invalid('source-list-incomplete', `The source id list for ${childId} is incomplete in ${rootId}.`);
    if (members.length && !present && ir.Recursive) {
      level.inner![sid] = inner;
    } else {
      const parts = validatedArchives(child, sources).parts;
      const moveParts = (items: IntegratedInnerPart[]): IntegratedInnerPart[] => items.map(part => ({
        ...part, rootSourceId: atSource.get(part.rootSourceId) ?? part.rootSourceId,
        integratedInner: moveParts(part.integratedInner ?? []),
      }));
      level.integratedInner!.push({ rootSourceId: sid, innerSourceIds: inner.sourceIds,
        mergedRootSourceId: inner.rootMergesWithPlacement ? inner.contentRootSourceId : undefined, integratedInner: moveParts(parts) });
    }
  }
  const derived = deriveLevelIds(rootId, level);
  const nodes = new Map<string, Object3D>();
  const ownNodes = (node: Object3D): void => {
    const id = identityIdOf(node);
    if (id && nodes.has(id)) invalid('duplicate-node', `Archive ${rootId} contains duplicate node id ${id}.`);
    if (id) nodes.set(id, node);
    const ref = node.userData.realvirtual?.AssetReference;
    if (!ref || ref.embedded === true) node.children.forEach(ownNodes);
  };
  ownNodes(root);
  for (const [sid, id] of derived) {
    const node = nodes.get(id);
    if (!node) invalid('node-missing', `Archive ${rootId} names missing node ${sid} (${id}).`);
    const ref = node.userData.realvirtual?.AssetReference;
    if (ref && ref.embedded !== true) level.inner![sid] = null;
  }
  const expected = relocation(rootId, rootId, level);
  for (const id of nodes.keys()) if (!expected.has(id)) invalid('added-node', `Archive ${rootId} contains added node ${id} whose original source identity is unavailable.`);
  return level;
}

/** Validate BEFORE a destination is edited; carry only source entries actually used by archives. */
export function validatedArchives(root: Object3D, sources: IntegratedSources): {
  parts: IntegratedInnerPart[]; sources: IntegratedSources;
} {
  const needed: IntegratedSources = {};
  const walk = (node: Object3D): IntegratedInnerPart[] => childrenOf(node).map(child => {
    const level = archivedLevel(child, sources);
    const ir = archiveOf(child)!;
    needed[ir.SourceSha256] = sources[ir.SourceSha256]!;
    return { rootSourceId: identityIdOf(child)!, innerSourceIds: level.sourceIds,
      mergedRootSourceId: level.rootMergesWithPlacement ? level.contentRootSourceId : undefined, integratedInner: walk(child) };
  });
  return { parts: walk(root), sources: needed };
}

/**
 * Copy semantics for an inner archive (Thomas, 2026-11-25): remapBindingForCopy handles its
 * own occurrence chain. Document values outside that chain follow this file's map too.
 * RootMerges is a boolean and Baseline contains hashes in SOURCE form, so both stay unchanged.
 * Fix1 review #5 remains format-blocked: an exact fingerprint inverse also needs a
 * per-reference-site rebase ledger (old address/value and qualifiers that were added).
 * Binding archives overrides, not every authored component value; Baseline is only a
 * hash. Do not replace that original baseline with the current, possibly edited state.
 */
export function rebaseArchive(
  original: Object3D, copy: Object3D, sources: IntegratedSources, fwd: ForwardMap,
  sourceScope: DocumentScope, documentScope: DocumentScope, sourceRoots?: Map<string, string>,
): void {
  const ir = archiveOf(original);
  if (!ir) return;
  const from = identityIdOf(original)!;
  const to = identityIdOf(copy)!;
  const binding = bindingOf(ir.Binding);
  if ((binding.placement as { signalMappings?: unknown[] } | undefined)?.signalMappings?.length) {
    invalid('signal-mapping', `Reference ${from} contains saved signal mappings that cannot be preserved by this operation. Keep it connected to its source.`);
  }
  const content = archivedLevel(original, sources);
  if (ir.RootMerges) sourceRoots?.set(ir.SourceSha256, content.contentRootSourceId);
  const own = buildForwardMap({ placementId: from, recursive: ir.Recursive, content });
  const replacements = new Map<string, string>();
  visitReferences({ AssetOverrides: binding.overrides, PlacementMeta: binding.placement }, ref => {
    if (ref.form === 'path' && ref.path.trim()) invalid('legacy-path', `Reference ${from} contains old path "${ref.path}" without its original file identity.`);
    if (ref.form !== 'address' || !ref.address) return;
    const { occurrence } = parseNodeAddress(ref.address);
    const self = occurrenceSegments(occurrence)[0] === from;
    const mapped = self ? own.map(ref.address) : fwd.contentRelative(ref.address);
    if (mapped.unresolved) invalid('binding-unmapped', `Reference ${from} cannot map address ${ref.address} from its saved binding.`);
    if (!self) replacements.set(ref.address, mapped.address);
  });
  let bindingText = remapBindingForCopy(ir.Binding, from, to, address => replacements.get(address) ?? address);
  if (!sameScope(sourceScope, documentScope)) {
    const qualified = decodeBinding(bindingText);
    // Thomas 2026-11-25: these are values of the PART, not of the outer document.
    qualifyIntegrationReferences({ AssetReference: qualified.reference, AssetOverrides: qualified.overrides }, sourceScope, documentScope);
    bindingText = canonicalJson(qualified);
  }
  copy.userData.realvirtual.IntegratedReference = { ...ir, Binding: bindingText };
}
