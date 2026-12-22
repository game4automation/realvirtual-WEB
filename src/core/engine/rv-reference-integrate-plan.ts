// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Read-only planning before the integration commits any tree changes. */
import type { Mesh, Object3D } from 'three';
import { MAX_REFERENCE_DEPTH, getAssetReference } from './rv-asset-reference';
import { identityIdOf } from './rv-decode-identity';
import { archiveOf, validatedArchives } from './rv-reference-integrate-archives';
import type { IntegrationSource } from './rv-reference-integrate-source';
import type { IntegrateLevel } from './rv-reference-integrate-map';
import type { IntegratedSources } from './rv-integrated-reference';
import { MAX_PLACEMENTS_PER_LOAD } from './rv-placement-instancer';
import { IntegrationRefusal } from './rv-reference-integrate-refusals';

export class IntegrationPlanError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Owned nodes only; opening references are leaves, as in the placement loader. */
export function integrationNodes(root: Object3D): Object3D[] {
  const out: Object3D[] = [];
  const walk = (node: Object3D): void => {
    out.push(node);
    const ref = getAssetReference(node);
    if (ref && !ref.embedded) return;
    node.children.forEach(walk);
  };
  walk(root);
  return out;
}

export interface IntegrationPlan {
  source: IntegrationSource;
  level: IntegrateLevel;
  sources: IntegratedSources;
  inner: Map<string, IntegrationPlan>;
}

export function planIntegration(
  source: IntegrationSource, recursive: boolean, chain: readonly (string | Object3D)[] = [], depth = 0,
  budget = { count: 0 },
): IntegrationPlan {
  if (++budget.count > MAX_PLACEMENTS_PER_LOAD) throw new IntegrationPlanError('placement-cap',
    `This operation exceeds the limit of ${MAX_PLACEMENTS_PER_LOAD} placements. Integrate fewer placements or turn off recursion.`);
  const key = source.key || source.sourceSha256 || source.tree;
  const part = source.tree.name || source.key || source.sourceSha256;
  if (chain.includes(key)) throw new IntegrationPlanError('reference-cycle', `Part "${part}" refers back to a part already in its chain. Remove the circular reference before integrating.`);
  if (depth > MAX_REFERENCE_DEPTH) throw new IntegrationPlanError('reference-depth', `Part "${part}" exceeds the nesting limit of ${MAX_REFERENCE_DEPTH}. Integrate without recursion.`);
  const root = source.tree;
  const contentRoot = !identityIdOf(root) && root.children.length === 1 ? root.children[0]! : root;
  if (archiveOf(root) || archiveOf(contentRoot)) throw new IntegrationPlanError('integrated-content-root',
    `part "${part}" already has an integration archive on its content root. Open the part and restore that reference before integrating this placement.`);
  const nodes = integrationNodes(root);
  const parametric = nodes.find(node => node.userData.realvirtual?.ParametricComponent);
  if (parametric) throw new IntegrationPlanError(parametric === root ? 'parametric-reference' : 'integration-parametric-content',
    `Part "${part}" contains parametric content at "${parametric.name}". Its generated identities would change on regeneration. Keep the part connected to its source.`);
  for (const node of nodes) {
    const rv = node.userData.realvirtual;
    // Part-owned SignalLinks with explicit same-file addresses are relocated to
    // their own schema-slot owners. Nested placement mappings have a different
    // scope and remain refused here; never treat them as part-owned node links.
    if (rv?.PlacementMeta?.signalMappings?.length) throw new IntegrationPlanError('integration-stored-reference-site-unsupported',
      `part "${part}", node "${node.name}": nested placement signal mappings cannot be preserved by this operation. Keep this placement connected to its source.`);
  }
  const rootId = identityIdOf(root);
  const merges = !(root as Mesh).isMesh && !!rootId;
  let archives: ReturnType<typeof validatedArchives>;
  archives = validatedArchives(root, source.sources);
  const level: IntegrateLevel = {
    contentRootSourceId: merges ? rootId! : '', rootMergesWithPlacement: merges,
    sourceIds: [...new Set(nodes.map(identityIdOf).filter((id): id is string => !!id))],
    inner: {}, integratedInner: archives.parts,
  };
  const inner = new Map<string, IntegrationPlan>();
  for (const node of nodes) {
    const ref = getAssetReference(node);
    if (node === root || !ref || ref.embedded) continue;
    const id = identityIdOf(node);
    if (!id) throw new IntegrationPlanError('reference-no-identity', `inner placement "${node.name}" in part "${part}" has no identity.`);
    level.inner![id] = null;
    if (!recursive) continue;
    if (ref.enabled === false) throw new IntegrationRefusal('integration-disabled-reference', `${part}, ${node.name}`);
    const child = source.inner[id];
    if (!child) throw new IntegrationPlanError('integration-payload-missing', `the recursive payload for placement "${node.name}" (${id}) in part "${part}" is missing.`);
    const plan = planIntegration(child, true, [...chain, key], depth + 1, budget);
    // A per-level source-id list (e.g. OriginalReferenceIds) of originally opening refs is missing from
    // the archive: a merged root alone cannot distinguish recursion from prior ownership.
    if (plan.level.rootMergesWithPlacement && plan.level.sourceIds.length === 1) throw new IntegrationPlanError('integration-root-only-inner-source',
      `placement "${node.name}" in part "${part}" has only an identified root. Integrate without recursion, or integrate the inner part separately first.`);
    level.inner![id] = plan.level;
    inner.set(id, plan);
  }
  return { source, level, sources: archives.sources, inner };
}

