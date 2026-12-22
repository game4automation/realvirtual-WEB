// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2492 — the insert step of the planner save bake (Gate rule 4b): a thin bridge.
 *
 * The work is the core `engine/rv-reference-integrate.ts` (ids, archive, override folding,
 * signal scope, pivot, shared geometry). This file only finds the reference nodes in the
 * RE-PARSED file tree of `bakeIntoGlb`'s full path, asks for each payload tree, hands both to
 * the core and puts the source id lists into the scene extras
 * (`scenes[0].extras.realvirtual.IntegratedSources`, once per source).
 *
 * It only ever touches the tree that is about to be EXPORTED AS BYTES. The live scene is never
 * edited here — it is rebuilt from those bytes by the one recipe (contract-bake-picking 1, 2).
 * `restore` is refused (plan-2494).
 */

import type { Object3D } from 'three';
import { integratedNodeId } from '../../engine/rv-reference-integrate-ids';
import { identityIdOf } from '../../engine/rv-decode-identity';
import type { IntegratedSources } from '../../engine/rv-integrated-reference';
import type { IntegratedReferenceEdit } from './rv-scene-edits';
import type { DocumentScope } from '../../library/library-origin';
import { reportProblem, type ProblemInput } from '../problems-store';
import type { IntegrationAddressContext } from '../../engine/rv-reference-integrate-addresses';
import { ensureIntegrationComponentTypes, integrationSourceOf } from '../../engine/rv-reference-integrate-source';
import { IntegrationRefusal, reportIntegrationRefusal } from '../../engine/rv-reference-integrate-refusals';

/** The frozen derivation (plan-2492 2.3) lives in the engine; re-exported for the callers of step 1. */
export { integratedNodeId };

/** The payload tree of one entry — the effective source tree of the placement. */
export type IntegratePayloadSource = (entry: IntegratedReferenceEdit) => Object3D | null | Promise<Object3D | null>;

export class IntegratePayloadMissingError extends Error {
  constructor(readonly placementId: string, why: string) {
    super(`Reference ${placementId} cannot be integrated: ${why}`);
    this.name = 'IntegratePayloadMissingError';
  }
}

/**
 * Replace each entry's reference node by own content. Throws before the export when a node,
 * a payload or the source hash is missing — a bake that integrates half is refused. The
 * source id lists are merged into `sceneExtras.realvirtual.IntegratedSources` (the carried
 * scene extras of the bake: written to the output when it is built). Returns the number of
 * integrated placements.
 */
export async function integrateReferencesIntoTree(
  tree: Object3D,
  entries: readonly IntegratedReferenceEdit[],
  payloadOf: IntegratePayloadSource | undefined,
  sceneExtras?: Record<string, unknown>,
  documentScope: DocumentScope = null,
  addressContexts?: IntegrationAddressContext[],
  problems?: ProblemInput[],
  // Only the full bake defers these to its final, owner-specific inventory.
  deferOverrideWarningsToInventory = false,
): Promise<number> {
  const { integrateReferenceNode, mergedSourceIds, ReferenceIntegrateError } = await import('../../engine/rv-reference-integrate');
  const pending: ProblemInput[] = [];
  const sourceRoots = new Map<string, string>();
  const sources: IntegratedSources = {};
  const saved = (sceneExtras?.realvirtual as { IntegratedSources?: IntegratedSources } | undefined)?.IntegratedSources;
  let done = 0;
  for (const entry of entries) {
    if (entry.state !== 'integrate') {
      throw new IntegratePayloadMissingError(entry.placementId, 'Restoring a reference is not available here. Reopen the original part before continuing.');
    }
    let refNode: Object3D | null = null;
    tree.traverse((n) => { if (!refNode && n !== tree && identityIdOf(n) === entry.placementId) refNode = n; });
    const p = refNode as Object3D | null;
    if (!p) throw new IntegratePayloadMissingError(entry.placementId, 'the file holds no node with this id.');
    const fresh = payloadOf ? await payloadOf(entry) : null;
    if (!fresh) throw new IntegratePayloadMissingError(entry.placementId, 'its payload is not available.');
    try {
      await ensureIntegrationComponentTypes(integrationSourceOf(fresh));
      const result = integrateReferenceNode({
        root: tree, placement: p, payload: fresh, sourceSha256: entry.sourceSha256, payloadSha256: entry.payloadSha256,
        integratedAt: entry.integratedAt, recursive: entry.recursive,
        documentScope,
      }, sourceRoots);
      addressContexts?.push({ placementId: entry.placementId, placementName: p.name,
        recursive: entry.recursive, content: result.level });
      for (const [sha, text] of Object.entries(result.sources)) {
        // The accumulated entry already includes the saved list after the first occurrence.
        sources[sha] = mergedSourceIds(sha, sources[sha] ?? saved?.[sha], text, sourceRoots.get(sha), tree);
      }
      for (const o of result.orphanedOverrides) {
        pending.push({ id: `integrate:${entry.placementId}:override:${o.key}`, severity: 'warning', code: 'override-orphaned',
          title: 'Override target is missing', detail: `Placement ${entry.placementId}: override ${o.key} found no target. Its value remains in the saved binding.` });
      }
      for (const finding of result.referenceFindings) pending.push({
        id: `integrate:${entry.placementId}:${finding.referrerId}:${finding.code}:${finding.path}`,
        severity: 'warning', code: finding.code === 'reference-ambiguous' ? 'reference-ambiguous' : 'reference-missing', title: 'Unresolved reference in integrated part',
        detail: `Placement ${entry.placementId}: "${finding.path}" is ${finding.code === 'reference-ambiguous' ? 'ambiguous' : 'missing'} in the part. The value was kept unresolved; open the part and repair the reference.`,
      });
      for (const address of result.unresolvedSourceReferences) pending.push({
        id: `integrate:${entry.placementId}:address:${address}`, severity: 'warning', code: 'reference-missing',
        title: 'Unresolved address in integrated part', detail: `Placement ${entry.placementId}: source address "${address}" could not be mapped and was kept verbatim.`,
      });
      if (!deferOverrideWarningsToInventory) for (const address of new Set(result.unresolvedOverrideReferences)) pending.push({
        id: `integrate:${entry.placementId}:override-value:${address}`, severity: 'warning', code: 'override-orphaned',
        title: 'Override reference target is missing', detail: `Placement ${entry.placementId}: override value "${address}" found no target. The address was kept verbatim.`,
      });
    } catch (e) {
      // The outer bake publishes errors and commits warnings only after ALL stages pass.
      // Preserve the typed code instead of wrapping it in a payload-missing error.
      if (!problems && (e instanceof ReferenceIntegrateError || e instanceof IntegrationRefusal)) {
        reportIntegrationRefusal(e, entry.placementId, e.code);
      }
      throw e;
    }
    done++;
  }
  if (sceneExtras && Object.keys(sources).length > 0) {
    const rv = { ...((sceneExtras.realvirtual as Record<string, unknown> | undefined) ?? {}) };
    rv.IntegratedSources = { ...saved, ...sources };
    sceneExtras.realvirtual = rv;
  }
  if (problems) problems.push(...pending); else pending.forEach(reportProblem);
  return done;
}
