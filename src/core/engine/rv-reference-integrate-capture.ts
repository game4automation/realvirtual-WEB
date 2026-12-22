// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Capture and compare every source file before a marker or payload is written (plan-2492 F8). */
import type { Object3D } from 'three';
import { MAX_REFERENCE_DEPTH, getAssetReference } from './rv-asset-reference';
import { getDecodeIdentity, identityIdOf } from './rv-decode-identity';
import { resolveReferenceUrl } from './rv-glb-compose';
import { MAX_PLACEMENTS_PER_LOAD, scopeOfAssetKey, type PlacementInstancer, type PlacementRef } from './rv-placement-instancer';
import { carryIntegrationSource, type IntegrationSource } from './rv-reference-integrate-source';
import { integrationNodes, IntegrationPlanError } from './rv-reference-integrate-plan';
import { byteOriginOf } from './rv-script-trust';
import { sidecarOf } from './rv-sidecar-origin';
import { hashForUrl } from '../library/rv-asset-hash-registry';
import { isStrictDocumentRef, type DocumentScope } from '../library/library-origin';
import { IntegrationRefusal, INTEGRATION_REFUSALS } from './rv-reference-integrate-refusals';

export const LIBRARY_PART_CHANGED = INTEGRATION_REFUSALS['integration-source-changed'];
export const LIBRARY_PART_UNVERIFIABLE = INTEGRATION_REFUSALS['integration-source-unverifiable'];

/** Owned nodes of a VISIBLE occurrence. Its root belongs to the containing file, its
 * children to this file; a nested placement is a leaf, even after it materialized. */
function visibleNodes(root: Object3D): Object3D[] {
  const out: Object3D[] = [];
  const walk = (node: Object3D): void => {
    out.push(node);
    const ref = getAssetReference(node);
    if (node !== root && ((ref && !ref.embedded) || typeof node.userData._layoutNestedOf === 'string')) return;
    node.children.forEach(walk);
  };
  walk(root);
  return out;
}

function visiblePlacement(root: Object3D | undefined, id: string): Object3D | undefined {
  return root ? visibleNodes(root).find(node => node !== root && identityIdOf(node) === id
    && (getAssetReference(node) !== null || typeof node.userData._layoutNestedOf === 'string')) : undefined;
}

function instanceDigestOf(baked: object | undefined, node: Object3D | undefined): string | undefined {
  let digest = byteOriginOf(baked).digest ?? byteOriginOf(node).digest;
  if (!digest && node) for (const own of visibleNodes(node)) { digest ??= byteOriginOf(own).digest; }
  return digest;
}

interface Captured {
  source: IntegrationSource;
  children: Array<{ id: string; ref: PlacementRef; entry: Captured }>;
  count: number;
  height: number;
}

/** Decode once per canonical source, compare EVERY occurrence, including nested ones. */
export function createIntegrationCapture(instancer: PlacementInstancer, recursive: boolean,
  checkTrust?: (source: Object3D, visible?: Object3D) => void,
): (
  ref: PlacementRef, scope: DocumentScope, visible?: Object3D,
) => Promise<IntegrationSource> {
  const reads = new Map<string, Promise<Captured>>();
  const cap = instancer.maxPlacementsPerLoad ?? MAX_PLACEMENTS_PER_LOAD;
  let charged = 0;
  const tooMany = (): never => { throw new IntegrationPlanError('placement-cap',
    `This operation exceeds the limit of ${cap} placements. Integrate fewer placements or turn off recursion.`); };
  const build = async (
    ref: PlacementRef, scope: DocumentScope, chain: readonly string[], depth: number, visible?: Object3D,
  ): Promise<Captured> => {
    const key = instancer.keyOf(ref, scope);
    if (chain.includes(key)) throw new IntegrationPlanError('reference-cycle', `Part "${ref.catalogId}" refers back to a part already in its reference chain. Remove that cycle before integrating.`);
    if (depth > MAX_REFERENCE_DEPTH) throw new IntegrationPlanError('reference-depth', `Part "${ref.catalogId}" exceeds the nesting limit of ${MAX_REFERENCE_DEPTH}. Integrate without recursion.`);
    // Keep the cheap pre-decode check: reading under a newly registered, incompatible
    // hash could otherwise fail the verification transport before we explain the change.
    const registryHash = hashForUrl(key)?.sha256;
    const visibleDigest = instanceDigestOf(instancer.peekBaked(ref, scope), visible);
    if (registryHash && visibleDigest && registryHash !== visibleDigest) throw new IntegrationPlanError('integration-source-changed', LIBRARY_PART_CHANGED);
    const keyedScope = scopeOfAssetKey(key);
    const contentScope = keyedScope === undefined ? scope : keyedScope;
    // URL-keyed files inherit their containing project's scope, just as materialization does.
    const readKey = `${key}\u0000${contentScope?.providerId ?? ''}\u0000${contentScope?.sourceId ?? ''}`;
    let pending = reads.get(readKey);
    if (!pending) {
      pending = (async (): Promise<Captured> => {
        const tree = await instancer.decodeFreshModel(ref, { scope, readOnly: true });
        const sourceSha256 = byteOriginOf(tree).digest;
        if (!sourceSha256) throw new IntegrationPlanError('integration-source-unverifiable', LIBRARY_PART_UNVERIFIABLE);
        const file = instancer.modelCache.decodedFileOf(tree);
        const rv = file?.extras.realvirtual as { IntegratedSources?: IntegrationSource['sources'] } | undefined;
        const source: IntegrationSource = {
          tree, key, sourceSha256, scope: contentScope,
          identity: file?.identity ?? getDecodeIdentity(tree), sources: rv?.IntegratedSources ?? tree.userData.realvirtual?.IntegratedSources ?? {}, inner: {},
        };
        const entry: Captured = { source, children: [], count: 1, height: 0 };
        if (recursive) for (const node of integrationNodes(tree)) {
          const reference = getAssetReference(node);
          if (node === tree || !reference || reference.embedded) continue;
          const id = identityIdOf(node);
          if (!id) throw new IntegrationPlanError('reference-no-identity', `Placement "${node.name}" has no stable identity. Save and reopen the part.`);
          if (reference.enabled === false) throw new IntegrationRefusal('integration-disabled-reference', node.name);
          const childRef: PlacementRef = { catalogId: reference.assetId, providerId: reference.providerId, sourceId: reference.sourceId, glbUrl: '' };
          if (!isStrictDocumentRef(childRef, source.scope) && reference.path) {
            childRef.glbUrl = resolveReferenceUrl(byteOriginOf(tree).sourceUrl ?? source.key, reference.path);
          }
          const child = await build(childRef, source.scope, [...chain, key], depth + 1, visiblePlacement(visible, id));
          // Weights count occurrences, not unique files. A diamond is rejected by its
          // cached subtree weights, without expanding its exponentially many paths.
          entry.count += child.count;
          if (entry.count > cap) tooMany();
          entry.height = Math.max(entry.height, child.height + 1);
          source.inner[id] = child.source;
          entry.children.push({ id, ref: childRef, entry: child });
        }
        carryIntegrationSource(source);
        return entry;
      })();
      reads.set(readKey, pending);
    }
    const entry = await pending;
    if (depth + entry.height > MAX_REFERENCE_DEPTH) throw new IntegrationPlanError('reference-depth', `The nested parts exceed the nesting limit of ${MAX_REFERENCE_DEPTH}. Integrate without recursion.`);
    return entry;
  };
  const verify = (entry: Captured, ref: PlacementRef, scope: DocumentScope, visible?: Object3D): void => {
    checkTrust?.(entry.source.tree, visible);
    const baked = instancer.peekBaked(ref, scope);
    const digest = instanceDigestOf(baked, visible);
    const registryHash = hashForUrl(entry.source.key)?.sha256;
    if (!digest) throw new IntegrationPlanError('integration-source-unverifiable', LIBRARY_PART_UNVERIFIABLE);
    if ((registryHash && registryHash !== digest) || digest !== entry.source.sourceSha256
      || (baked && sidecarOf(entry.source.tree) !== sidecarOf(baked))) throw new IntegrationPlanError('integration-source-changed', LIBRARY_PART_CHANGED);
    for (const child of entry.children) verify(child.entry, child.ref, entry.source.scope, visiblePlacement(visible, child.id));
  };
  return async (ref, scope, visible) => {
    const entry = await build(ref, scope, instancer.documentKey ? [instancer.documentKey] : [], 0, visible);
    if (charged + entry.count > cap) tooMany();
    charged += entry.count;
    verify(entry, ref, scope, visible);
    return entry.source;
  };
}
