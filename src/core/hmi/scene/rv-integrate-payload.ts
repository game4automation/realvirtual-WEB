// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-integrate-payload — the INTEGRATION PAYLOAD of an `integrateReference` marker
 * (plan-2492 Phase 1 step 2b-1, Gate finding 8).
 *
 * The payload is the EFFECTIVE source tree of a library part at the moment it was
 * integrated (decoded fresh, `.kin.json` sidecar applied, no naming scan), serialised
 * ONCE as a GLB through the existing export path (`objectToGlb` of
 * `sceneMirroringLoad`, the pair the planner save uses — no second bake path,
 * contract-bake-picking 1 and 2) and stored under the sha256 of its own bytes in the
 * content-addressed GLB cache (`rv-cad-glb-cache`, like an `importCad` conversion).
 * The op carries that sha256; a bake, a redo and the replay of a restored op log read
 * the payload by it and never reach for the current library.
 *
 * ## Identity
 * The seeded ids of a decoded tree (`_rvNodeId`) are runtime keys and a re-parse
 * derives them from the NEW file's paths. So every node's effective identity is
 * written as an authored `realvirtual.NodeId` into the serialised copy (the same
 * step the planner save takes for a web-saved file, contract-node-identity 3 and 6:
 * the strings stay what they were, only the carrier changes). A neutral wrapper can
 * carry the removed file scene's id. Integration merges it into the placement while
 * the transformed child keeps its own source id for derivation. After parsing we
 * strip new seeds so nodes without an original id stay unidentified. The caller's
 * tree is not modified.
 *
 * Loaded on first use only (`scene-base-switch-apply`, the bake bridge): not on the
 * start path.
 */

import { Group, type Object3D } from 'three';
import { identityIdOf, stripSeededNodeIds } from '../../engine/rv-decode-identity';
import { setNodeId } from '../../engine/rv-node-id';
import { parseGlbSubtree } from '../../engine/rv-glb-parse';
import { sha256Hex, getCadGlb, putCadGlb } from '../../import/rv-cad-glb-cache';
import { carryIntegrationSource, integrationSourceOf, migrateIntegrationReferences, type IntegrationSource } from '../../engine/rv-reference-integrate-source';

/**
 * Fixed quality token of the payload entries. The cache is content-addressed: an entry is
 * the bytes whose sha256 is its key, so even a collision with another token's key would
 * hand out the same bytes.
 */
export const INTEGRATE_PAYLOAD_QUALITY = 'integration-payload-v1';

/** A serialised payload: the bytes and their sha256 (the cache key and `payloadSha256` of the op). */
export interface SerialisedPayload { bytes: ArrayBuffer; sha256: string }

/** Serialise the effective source tree. `tree` is not modified. */
export async function serialisePayload(tree: Object3D): Promise<SerialisedPayload> {
  const { objectToGlb, sceneMirroringLoad } = await import('../../import/rv-import-object');
  // Files stay separate in this payload-only envelope: ids are unique per FILE, not globally.
  // The envelope never becomes document content. Parsing removes it and restores the source graph.
  const envelope = new Group();
  envelope.name = 'IntegrationPayload';
  envelope.userData.rvIntegrationPayload = 1;
  const indices = new Map<IntegrationSource, number>();
  const append = (source: IntegrationSource): number => {
    const have = indices.get(source);
    if (have !== undefined) return have;
    const index = envelope.children.length;
    indices.set(source, index);
    const file = new Group();
    file.name = `IntegrationFile_${index}`;
    envelope.add(file);
    const copy = source.tree.clone(true);
    migrateIntegrationReferences(source.tree, copy, source.identity);
    const originals: Object3D[] = [];
    source.tree.traverse(n => originals.push(n));
    let at = 0;
    copy.traverse(n => {
      const id = identityIdOf(originals[at++]);
      if (id) setNodeId(n, id);
    });
    stripSeededNodeIds(copy);
    file.add(copy);
    const inner = Object.fromEntries(Object.keys(source.inner).sort().map(id => [id, append(source.inner[id]!)]));
    file.userData.rvIntegrationFile = {
      key: source.key, sourceSha256: source.sourceSha256, scope: source.scope, sources: source.sources, inner,
    };
    return index;
  };
  append(integrationSourceOf(tree));
  const bytes = await objectToGlb(sceneMirroringLoad(envelope));
  return { bytes, sha256: await sha256Hex(bytes) };
}

/** Parse payload bytes into the tree the integration core takes (`payload` of `integrateReferenceNode`). */
export async function parsePayload(bytes: ArrayBuffer): Promise<Object3D> {
  const root = await parseGlbSubtree(bytes);
  // A node the source had no identity for must have none now: only the stamped ids are identities.
  stripSeededNodeIds(root);
  if (root.userData.rvIntegrationPayload === undefined) {
    // Earlier payloads did not retain the authored index. Any remaining path is explicitly
    // unresolved; the new payload file's identity must never stand in for the original file.
    carryIntegrationSource({ ...integrationSourceOf(root), identity: null });
    return root;
  }
  if (root.userData.rvIntegrationPayload !== 1) throw new Error('Unsupported integration payload version.');
  const sources: IntegrationSource[] = root.children.map(file => {
    const metadata = file.userData.rvIntegrationFile as Omit<IntegrationSource, 'tree' | 'identity' | 'inner'> | undefined;
    if (!metadata || file.children.length !== 1 || typeof metadata.key !== 'string'
      || typeof metadata.sourceSha256 !== 'string' || !metadata.sources) throw new Error('Invalid integration payload file.');
    return { ...metadata, tree: file.children[0]!, identity: null, inner: {} };
  });
  root.children.forEach((file, index) => {
    const inner = file.userData.rvIntegrationFile.inner as Record<string, number>;
    for (const [id, childIndex] of Object.entries(inner)) {
      if (!Number.isInteger(childIndex) || !sources[childIndex]) throw new Error('Invalid integration payload source index.');
      sources[index]!.inner[id] = sources[childIndex]!;
    }
    sources[index]!.tree.removeFromParent();
    carryIntegrationSource(sources[index]!);
  });
  if (!sources[0]) throw new Error('The integration payload contains no source file.');
  return sources[0].tree;
}

/** Store the bytes in the content-addressed cache; the tier that accepted them ('none' = not durable). */
export function storePayload(payload: SerialisedPayload): ReturnType<typeof putCadGlb> {
  return putCadGlb(payload.sha256, INTEGRATE_PAYLOAD_QUALITY, payload.bytes);
}

/** The bytes under `sha256` in the cache, or null — never a different payload (the hash is verified). */
export async function loadPayloadBytes(sha256: string): Promise<ArrayBuffer | null> {
  if (!sha256) return null;
  const bytes = await getCadGlb(sha256, INTEGRATE_PAYLOAD_QUALITY);
  if (!bytes) return null;
  return (await sha256Hex(bytes)) === sha256 ? bytes : null;
}

/**
 * The payload source of ONE bake: `payloadSha256` → the parsed tree, decoded once per payload
 * (every placement of the same source is cloned from that one tree — shared geometry, plan 2.3).
 * Bytes come from `held` (an accelerator of the session) or from the cache; a payload that is in
 * neither resolves to null and the bake refuses. Nothing here reads the library.
 */
export function payloadResolver(
  held: ReadonlyMap<string, ArrayBuffer>,
  read: (sha256: string) => Promise<ArrayBuffer | null> = loadPayloadBytes,
): (entry: { payloadSha256: string }) => Promise<Object3D | null> {
  const trees = new Map<string, Promise<Object3D | null>>();
  return (entry) => {
    const sha = entry.payloadSha256;
    if (!sha) return Promise.resolve(null);
    let tree = trees.get(sha);
    if (!tree) {
      tree = (async () => {
        const bytes = held.get(sha) ?? await read(sha);
        return bytes ? parsePayload(bytes) : null;
      })();
      trees.set(sha, tree);
    }
    return tree;
  };
}
