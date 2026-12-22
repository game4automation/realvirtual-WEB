// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Lazy preparation of a duplicate's ids and archive text (node-identity 6).
 * The synchronous instantiator never imports the integration implementation. */
import type { Object3D } from 'three';
import { identityIdOf } from './rv-decode-identity';
import { archiveOf, archivedLevel } from './rv-reference-integrate-archives';
import { deriveLevelIds, remapBindingForCopy } from './rv-reference-integrate-map';
import { occurrenceSegments, parseNodeAddress } from './rv-node-id';
import { mintFromIdMap, type NodeIdMap } from './rv-subtree-instantiate';
import type { IntegratedSources } from './rv-integrated-reference';

export interface IntegratedSubtreeCopy {
  idMap: NodeIdMap;
  /** Original archive root id → remapped binding; all other archive fields stay byte-identical. */
  integratedBindings: Record<string, string>;
  afterIdentity: (pairs: ReadonlyMap<Object3D, Object3D>) => void;
}

/** Validate and prepare before the duplicate is attached or registered. Source, supplied
 * map and source lists are never edited. Includes archives inside an enclosing group. */
export function prepareIntegratedSubtreeCopy(
  source: Object3D, supplied?: Readonly<NodeIdMap> | null, sourceLists?: IntegratedSources,
): IntegratedSubtreeCopy {
  const sources: IntegratedSources = { ...(sourceLists ?? {}) };
  if (!sourceLists) for (let parent: Object3D | null = source; parent; parent = parent.parent) {
    const entries = parent.userData.realvirtual?.IntegratedSources as IntegratedSources | undefined;
    for (const [sha, text] of Object.entries(entries ?? {})) {
      if (sources[sha] !== undefined && sources[sha] !== text) throw new Error(`Cannot duplicate the integrated part: source list ${sha} is inconsistent. Reopen the document.`);
      sources[sha] = text;
    }
  }
  const idMap: NodeIdMap = { ...(supplied ?? {}) };
  const archives: Object3D[] = [];
  const seen = new Set<string>();
  const walk = (node: Object3D): void => {
    const id = identityIdOf(node);
    if (id && seen.has(id)) throw new Error(`Cannot duplicate the integrated part: node id ${id} occurs twice. Repair the document first.`);
    if (id) seen.add(id);
    if (archiveOf(node)) archives.push(node);
    const ref = node.userData.realvirtual?.AssetReference;
    if (!ref || ref.embedded === true) node.children.forEach(walk);
  };
  walk(source);
  // Preorder matters: an inner archive's new root is derived by the enclosing
  // archive before its own descendants are derived from that root.
  for (const root of archives) {
    const from = identityIdOf(root);
    if (!from) throw new Error('Cannot duplicate the integrated part: its archive root has no identity. Reopen the document.');
    const level = archivedLevel(root, sources);
    const to = mintFromIdMap(idMap, from);
    const before = deriveLevelIds(from, level);
    const after = deriveLevelIds(to, level);
    for (const [sid, oldId] of before) {
      const next = after.get(sid)!;
      if (idMap[oldId] !== undefined && idMap[oldId] !== next) throw new Error(`Cannot duplicate the integrated part: the saved id map disagrees for ${oldId}. Reopen the document before retrying.`);
      idMap[oldId] = next;
    }
  }
  // Fill ordinary enclosing/peer nodes too, so archived references to another
  // copied node follow it exactly like active references in the same duplicate.
  for (const id of seen) mintFromIdMap(idMap, id);
  const remap = (address: string): string => {
    const { occurrence, nodeId } = parseNodeAddress(address);
    const segments = occurrenceSegments(occurrence);
    if (!segments.length) return idMap[nodeId] ? `#${idMap[nodeId]}` : address;
    return idMap[segments[0]] ? `${[idMap[segments[0]], ...segments.slice(1)].join('/')}#${nodeId}` : address;
  };
  const integratedBindings: Record<string, string> = {};
  for (const root of archives) {
    const id = identityIdOf(root)!;
    integratedBindings[id] = remapBindingForCopy(archiveOf(root)!.Binding, id, idMap[id], remap);
  }
  return { idMap, integratedBindings, afterIdentity: pairs => {
    for (const root of archives) {
      // Archive text is not an active reference. Only the explicit, lazy copy
      // preparation may remap it; its Baseline and source list stay unchanged.
      pairs.get(root)!.userData.realvirtual.IntegratedReference.Binding = integratedBindings[identityIdOf(root)!];
    }
  } };
}
