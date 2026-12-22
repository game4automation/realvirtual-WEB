// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * scene-base-switch-apply — the work of a base switch (plan-2492, Gate rule 4b):
 * bake the marker's bytes, show them, take them back. Loaded on first use by
 * `scene-base-switch.ts`, which holds the state and explains the model.
 *
 * Every function here runs INSIDE the document's op queue slot of the marker
 * (the executor calls it), except {@link integrateReferences}, which prepares
 * the payloads and then queues the marker like any other op.
 *
 * The view is only ever changed by `SceneBaseSwitch.reproject`, i.e. by loading bytes
 * through `prepareAndBake` (contract-bake-picking 1 and 2).
 */

import type { RvBaseSwitchOp, RvEditorReturnOp, RvIntegrateReferenceOp, RvOp } from '../../ops/rv-unified-ops';
import { freshOpId } from '../../ops/rv-op-utils';
import { macrosForEmbed } from '../../editor/rv-macro-store';
import { isBaseSwitchOp, materialise, opsAfterBaseSwitch, type IntegrateReferenceTarget } from './rv-scene-edits';
import { collectPlacementNodes } from './rv-scene-glb-read';
import {
  EDITOR_RETURN_REDO_GONE, EDITOR_RETURN_UNDO_GONE, PREBASE_GONE, reportEditorReturnProblem, type SceneBaseSwitch,
} from './scene-base-switch';
import { reportUndoUnavailable } from './scene-base-store';
import { payloadResolver, serialisePayload, storePayload } from './rv-integrate-payload';
import { createIntegrationCapture, LIBRARY_PART_CHANGED, LIBRARY_PART_UNVERIFIABLE } from '../../engine/rv-reference-integrate-capture';
import { IntegrationPlanError } from '../../engine/rv-reference-integrate-plan';
import { ensureIntegrationComponentTypes, IntegrationSourceError, type IntegrationSource } from '../../engine/rv-reference-integrate-source';
import { ReferenceIntegrateError } from '../../engine/rv-reference-integrate';
import { reportProblem, clearProblem, getProblems, type ProblemInput } from '../problems-store';
import { getVariantsSavePayload } from '../rv-run-lease';
import { getAssetReference } from '../../engine/rv-asset-reference';
import { IntegrationRefusal, reportIntegrationRefusal as publishIntegrationRefusal } from '../../engine/rv-reference-integrate-refusals';
import { assertDocumentIntegrationTrust, assertIntegrationTrust } from '../../engine/rv-reference-integrate-trust';
import { recordIntegrationBase } from '../../engine/rv-integration-base-origin';
import { IntegratePayloadMissingError } from './rv-scene-glb-bake-integrate';
import { checkOpExecutionGuard } from '../../ops/rv-op-execution-guard';
export { LIBRARY_PART_CHANGED, LIBRARY_PART_UNVERIFIABLE };

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function refuse(sw: SceneBaseSwitch): void {
  const refusal = sw.refusalError();
  if (refusal) throw refusal;
}

/** One caller-owned report for preflight, trial bake and queued execution alike.
 * Nested entry/executor catches rethrow the same error and must not report twice. */
function reportIntegrationRefusal(error: unknown, subject: string): void {
  if (!(error instanceof IntegrationRefusal || error instanceof IntegrationPlanError
    || error instanceof IntegrationSourceError || error instanceof ReferenceIntegrateError
    || error instanceof IntegratePayloadMissingError)) return;
  const code = error instanceof IntegratePayloadMissingError ? 'integration-payload-missing' : error.code;
  publishIntegrationRefusal(error, subject, code);
}

function integrationTrustHost(sw: SceneBaseSwitch) {
  const plugin = sw.viewer.getPlugin('web-component') as { scriptsAllowedFor?: (path: string) => boolean } | undefined;
  return { placements: sw.viewer.placements, getSignatureState: () => sw.viewer.getSignatureState(),
    allowUntrustedLogic: sw.viewer.allowUntrustedLogic, scriptsAllowedFor: plugin?.scriptsAllowedFor?.bind(plugin) };
}

/** Redo still has the placements restored by undo. A replay in a new session
 * may no longer have them: then the normal own-document storage boundary applies;
 * payload JSON is never used to invent a former placement permission. */
function checkReplayTrust(sw: SceneBaseSwitch, op: RvIntegrateReferenceOp): void {
  const root = sw.viewer.currentModelRoot;
  if (!root) return;
  const host = integrationTrustHost(sw);
  assertDocumentIntegrationTrust(host, root);
  const placed = collectPlacementNodes(root);
  const redo = sw.document.redoBranch?.().some(entry => entry.id === op.id) ?? false;
  for (const ref of op.references) {
    const entry = placed.find(p => `#${p.placement.id}` === ref.address);
    if (!entry) continue;
    if (getAssetReference(entry.node)?.enabled === false) throw new IntegrationRefusal('integration-disabled-reference', entry.node.name);
    const instance = host.placements.instanceOf(entry.node);
    if (!instance) {
      if (!redo) continue; // New-session draft replay: own stored document, no former runtime permission.
      throw new IntegrationRefusal('integration-trust-unknown', entry.node.name);
    }
    assertIntegrationTrust(host, instance.baked.template, entry.node);
  }
}

/** Bake the bytes `op` stands for: the state before it plus the insert step. */
async function bakeMarker(sw: SceneBaseSwitch, op: RvIntegrateReferenceOp, prefix: readonly RvOp[], held = sw.payloadBytes, problems?: ProblemInput[]): Promise<ArrayBuffer> {
  const source = await sw.effectiveBase(prefix);
  const registry = sw.viewer.registry;
  if (!source || !registry) throw new IntegrationRefusal('integration-base-unavailable');
  const { bakeIntoGlb, makeRegistryBakeResolver } = await import('./rv-scene-glb-bake');
  const result = await bakeIntoGlb(
    source,
    materialise([...opsAfterBaseSwitch(prefix), op]),
    makeRegistryBakeResolver(registry, sw.viewer.lastLoadResult?.composition?.frames ?? []),
    {
      expectedNames: registry.getGltfNodeNames(),
      settings: sw.host.settings(),
      documentScope: sw.viewer.currentModelScope ?? null,
      macros: macrosForEmbed(sw.document),
      variants: getVariantsSavePayload(),
      // The payload is read from the content-addressed cache by its hash (held bytes only
      // accelerate); a payload that is in neither refuses the bake. The library is never asked.
      integratePayload: payloadResolver(held),
      integrationProblems: problems,
    },
  );
  for (const warning of result.warnings) console.warn('[scene-base-switch]', warning);
  return recordIntegrationBase(toArrayBuffer(result.glb));
}

/**
 * Forward: integrate (or redo). The marker is NOT in the log yet — the document
 * records it after this resolves — so the log as it stands is the state before it.
 */
export async function applyBaseSwitchForward(sw: SceneBaseSwitch, op: RvBaseSwitchOp): Promise<void> {
  if (op.kind === 'editorReturn') return applyEditorReturnForward(sw, op);
  try { await applyForward(sw, op); }
  catch (error) { reportIntegrationRefusal(error, op.id); throw error; }
}

async function applyForward(sw: SceneBaseSwitch, op: RvIntegrateReferenceOp): Promise<void> {
  refuse(sw);
  const prepared = sw.prepared.get(op.id);
  if (prepared) {
    if (!prepared()) throw new IntegrationRefusal('integration-document-changed');
  } else checkReplayTrust(sw, op);
  const prefix = [...sw.document.ops];
  // A redo finds the bytes it produced the first time; otherwise they are baked.
  let bytes = await sw.bytesOf(op.id);
  let pendingProblems: ProblemInput[] | undefined;
  if (!bytes) {
    const problems: ProblemInput[] = [];
    bytes = await bakeMarker(sw, op, prefix, sw.payloadBytes, problems);
    pendingProblems = problems.map(problem => ({ ...problem, id: `integrate:${op.id}:${problem.id}` }));
  }
  if (!prepared) checkReplayTrust(sw, op);
  if (pendingProblems) sw.integrationProblems.set(op.id, pendingProblems);
  sw.host.cancelAutosave();
  try {
    await sw.reproject(bytes, []);
  } catch (e) {
    await showAgain(sw, prefix, 'a failed integrate');
    throw e;
  }
  sw.adopt(op.id, bytes);
  for (const problem of sw.integrationProblems.get(op.id) ?? []) reportProblem(problem);
}

/**
 * plan-2624: the `editorReturn` marker ("Return from editor"). Its bytes are the
 * editor's authored export and are never baked. The FIRST apply (recorded by the
 * handover release, `prepared`) does not reload: the binder's own scene recompose
 * reloads from the effective base right after, which is these bytes. A redo (or
 * a replay) shows them again — and without the bytes it is refused with a clear
 * message, never rebuilt from the log by path (contract-node-identity 4).
 */
async function applyEditorReturnForward(sw: SceneBaseSwitch, op: RvEditorReturnOp): Promise<void> {
  const refusal = sw.editorReturnRefusal();
  if (refusal) throw new Error(refusal);
  const first = sw.prepared.get(op.id);
  const bytes = await sw.bytesOf(op.id);
  if (!bytes) {
    if (!first) reportEditorReturnProblem(`redo:${op.id}`, 'Redo of "Return from editor" refused', EDITOR_RETURN_REDO_GONE);
    throw new Error(EDITOR_RETURN_REDO_GONE);
  }
  // R1: the awaits above gave way; the document that was bound is asked again at the mutation boundary.
  checkOpExecutionGuard(op);
  sw.host.cancelAutosave();
  if (!first) {
    try {
      await sw.reproject(bytes, []);
    } catch (e) {
      await showAgain(sw, [...sw.document.ops], 'a failed redo of a return from the editor');
      throw e;
    }
  }
  sw.adopt(op.id, bytes);
}

/**
 * Inverse: undo. The marker is still in the log (the document pops it after this
 * resolves); the state to show is everything before it.
 */
export async function applyBaseSwitchInverse(sw: SceneBaseSwitch, op: RvBaseSwitchOp): Promise<void> {
  const editorReturn = op.kind === 'editorReturn';
  if (editorReturn) {
    const refusal = sw.editorReturnRefusal();
    if (refusal) throw new Error(refusal);
  } else refuse(sw);
  const gone = (): Error => {
    // The guard saw an entry; the store no longer has its bytes (swept, evicted).
    if (editorReturn) {
      reportEditorReturnProblem(`undo:${op.id}`, 'Undo of "Return from editor" refused', EDITOR_RETURN_UNDO_GONE);
      return new Error(EDITOR_RETURN_UNDO_GONE);
    }
    reportUndoUnavailable(op.id, PREBASE_GONE);
    return new Error('The base before this integration is no longer held.');
  };
  const ops = sw.document.ops;
  const at = ops.findIndex((entry) => entry.id === op.id);
  if (at < 0) throw new Error(`The ${editorReturn ? 'return from the editor' : 'integration'} is not in the history of this document.`);
  const prefix = ops.slice(0, at);
  if (sw.folded?.markerId === op.id) {
    // The history cap had made this marker's bytes the root; the root is back.
    if (!sw.folded.bytes) throw gone();
    sw.store.adoptProjectedBaseBytes(sw.folded.bytes, true);
    sw.folded = null;
  }
  const base = await sw.effectiveBase(prefix);
  if (!base) throw gone();
  sw.host.cancelAutosave();
  try {
    await sw.reproject(base, opsAfterBaseSwitch(prefix));
  } catch (e) {
    await showAgain(sw, ops.slice(0, at + 1), 'a failed undo of an integration');
    throw e;
  }
  for (const problem of getProblems()) if (problem.id.startsWith(`integrate:${op.id}:`)) clearProblem(problem.id);
  // The base that is shown again is the effective one: back in memory.
  for (let i = prefix.length - 1; i >= 0; i--) {
    if (!isBaseSwitchOp(prefix[i])) continue;
    sw.held.set(prefix[i].id, base);
    break;
  }
}

/** Put the view back to the state of `log` after a reload failed half-way. */
async function showAgain(sw: SceneBaseSwitch, log: readonly RvOp[], after: string): Promise<void> {
  try {
    const base = await sw.effectiveBase(log);
    if (base) await sw.reproject(base, opsAfterBaseSwitch(log));
  } catch (recovery) {
    console.error(`[scene-base-switch] the view could not be restored after ${after}:`, recovery);
  }
}

/**
 * Integrate the placements `placementIds` as ONE marker.
 *
 * Before ANY change the freshly read source of every placement is compared with what the
 * visible placement stands on: the digest of the bytes (`byteOriginOf`, the same on the fresh
 * tree, the baked asset and the placement root), the registry's current hash for the part, and
 * the `.kin.json` sidecar that was applied. A deviation stops the command with
 * {@link LIBRARY_PART_CHANGED}; the read itself leaves the model cache alone (`readOnly`).
 * Then the EFFECTIVE tree of each distinct source is serialised ONCE into the content-addressed
 * cache and the op carries its hash; every placement of the same source shares that one payload
 * (and so its geometry). A recursive payload holds every source file in the same marker.
 */
export async function integrateReferences(
  sw: SceneBaseSwitch,
  placementIds: readonly string[],
  opts: { recursive?: boolean; all?: boolean },
): Promise<void> {
  try { await integrateReferencesImpl(sw, placementIds, opts); }
  catch (error) { reportIntegrationRefusal(error, placementIds.join(',')); throw error; }
}

async function integrateReferencesImpl(sw: SceneBaseSwitch, placementIds: readonly string[], opts: { recursive?: boolean; all?: boolean }): Promise<void> {
  refuse(sw);
  const root = sw.viewer.currentModelRoot;
  if (!root) throw new IntegrationRefusal('integration-no-document');
  if (placementIds.length === 0) throw new IntegrationRefusal('integration-empty-selection');
  const placed = collectPlacementNodes(root);
  const scope = sw.viewer.currentModelScope ?? null;
  const instancer = sw.viewer.placements;

  // 1. Read and compare: nothing is written, nothing of the model cache is touched.
  const checks: Array<() => void> = [];
  const trustHost = () => integrationTrustHost(sw);
  const capture = createIntegrationCapture(instancer, opts.recursive === true, (source, visible) => {
    // Disabled selections reach the existing trial-bake refusal. No runtime
    // permission is inferred for content that will never be committed.
    if (visible && getAssetReference(visible)?.enabled === false) return;
    const check = () => assertIntegrationTrust(trustHost(), source, visible);
    check(); checks.push(check);
  });
  const checkDocument = () => assertDocumentIntegrationTrust(trustHost(), root);
  checkDocument(); checks.push(checkDocument);
  // Check EVERY selected occurrence before even reading the first source. A
  // gated later selection must not warm a source/payload cache along the way.
  const selected = placementIds.map(placementId => {
    const entry = placed.find(p => p.placement.id === placementId);
    if (!entry) throw new IntegrationRefusal('integration-reference-missing', placementId);
    if (getAssetReference(entry.node)?.enabled === false) {
      // Authored-off references have no instance and need no source read. A
      // still materialized switched-off selection uses the existing dry bake.
      if (!instancer.instanceOf(entry.node)) throw new IntegrationRefusal('integration-disabled-reference', entry.node.name);
      return entry;
    }
    if (instancer.state === 'materializing') throw new IntegrationRefusal('integration-reference-loading', entry.node.name);
    const instance = instancer.instanceOf(entry.node);
    if (!instance) throw new IntegrationRefusal('integration-reference-missing', entry.node.name);
    assertIntegrationTrust(trustHost(), instance.baked.template, entry.node);
    return entry;
  });
  const fresh = new Map<string, IntegrationSource>();
  const sourceOfPlacement = new Map<string, string>();
  const integratedAt = new Date().toISOString();
  for (const entry of selected) {
    const placementId = entry.placement.id;
    const ref = {
      catalogId: entry.placement.catalogId, glbUrl: entry.placement.glbUrl,
      providerId: entry.placement.providerId, sourceId: entry.placement.sourceId,
    };
    const sourceKey = instancer.keyOf(ref, scope);
    sourceOfPlacement.set(placementId, sourceKey);
    const source = await capture(ref, scope, entry.node);
    fresh.set(sourceKey, source);
  }

  // Serialise locally before the trial: it MUST read the same payload bytes as replay.
  // No content-addressed cache, held payload or marker is written until the bake passes.
  const payloads = new Map<string, Awaited<ReturnType<typeof serialisePayload>>>();
  const localBytes = new Map<string, ArrayBuffer>();
  const payloadOf = new Map<string, string>();
  for (const [sourceKey, source] of fresh) {
    await ensureIntegrationComponentTypes(source, sw.viewer.features);
    const payload = await serialisePayload(source.tree);
    payloads.set(payload.sha256, payload);
    localBytes.set(payload.sha256, payload.bytes);
    payloadOf.set(sourceKey, payload.sha256);
  }

  const references: IntegrateReferenceTarget[] = placementIds.map((placementId) => {
    const sourceKey = sourceOfPlacement.get(placementId)!;
    return {
      address: `#${placementId}`,
      payloadSha256: payloadOf.get(sourceKey)!,
      sourceSha256: fresh.get(sourceKey)!.sourceSha256,
    };
  });
  const op: RvIntegrateReferenceOp = {
    id: freshOpId(), ts: Date.now(), schemaV: 1,
    kind: 'integrateReference',
    references,
    recursive: opts.recursive === true,
    integratedAt,
    ...(opts.all ? { all: true as const } : {}),
  };
  const prefix = [...sw.document.ops];
  const problems: ProblemInput[] = [];
  const bytes = await bakeMarker(sw, op, prefix, localBytes, problems);
  // Preparing is outside the op queue. Refuse a stale trial rather than reuse bytes
  // for a different log/root. The executor repeats this check in its queue slot.
  const unchanged = (): boolean => {
    refuse(sw);
    if (sw.viewer.currentModelRoot !== root || sw.document.ops.length !== prefix.length
      || !sw.document.ops.every((entry, i) => entry === prefix[i])) return false;
    checks.forEach(check => check());
    return true;
  };
  if (!unchanged()) throw new IntegrationRefusal('integration-document-changed');

  sw.preparing++;
  try {
    // Stage only in session memory. Consent may still be revoked before the
    // queued executor runs; such a refusal must leave no persistent payload.
    for (const payload of payloads.values()) {
      sw.payloadBytes.set(payload.sha256, payload.bytes);
    }
    // bytesOf is the existing redo/cache path. Do not persist/adopt a marker until
    // its executor has successfully shown these exact preflight bytes.
    sw.held.set(op.id, bytes);
    sw.integrationProblems.set(op.id, problems.map(problem => ({ ...problem, id: `integrate:${op.id}:${problem.id}` })));
    sw.prepared.set(op.id, unchanged);
    await sw.store.applyOp(op);
    if (!sw.document.ops.some(entry => entry.id === op.id)) {
      throw new IntegrationRefusal('integration-not-accepted');
    }
    // The committed marker already holds its exact baked base. Persist payloads
    // only now, for future replay; memory remains the fallback if storage is full.
    for (const payload of payloads.values()) {
      let reason = 'Persistent storage is unavailable.';
      try { if (await storePayload(payload) !== 'none') continue; }
      catch (error) { reason = error instanceof Error ? error.message : String(error); }
      // The edit is already accepted. Its held bytes remain replayable and
      // saveable; a persistence failure is a warning, never a failed edit.
      reportProblem({ id: `integrate:${op.id}:payload:${payload.sha256}`, severity: 'warning', code: 'integration-payload-session-only',
        title: 'Integration payload is held in this session',
        detail: `Payload ${payload.sha256} is kept in memory. ${reason} Save the document before closing this session.` });
    }
  } finally {
    sw.prepared.delete(op.id);
    sw.preparing--;
    sw.reconcile();
  }
}
