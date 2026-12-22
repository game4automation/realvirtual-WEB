// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { trackPlacementLoadWork } from '../../core/engine/rv-scene-ready';
import { rethrowNativeConsent } from '../../core/project/rv-native-consent-protocol';
import { isNativeConsentFailure } from '../../core/project/rv-native-consent-check';
import { awaitParametricRequest, checkParametricRequest,
  type ParametricRunOptions } from '../../core/engine/rv-parametric-request';
import { parametricCommandLifetime, parametricRequestRefusal } from './planner-parametric-request';

/**
 * planner-parametric — parameters per placement (plan-650 Phase 5, F17).
 *
 * A placement of a parametric family carries its own values as
 * `AssetOverrides.byNodeId[<family NodeId>].ParametricComponent.Values` — the
 * existing override format, persisted by the routed `setField` of the family
 * node (rv-scene-glb-bake: an edit inside a live placement lands in that
 * placement's `AssetOverrides`). The flow is ONE path for do, undo and redo:
 *
 *   layout.setParams → normalize → setField(familyPath, ParametricComponent, Values)
 *     → scene executor → emitParametricValuesChanged
 *     → {@link handleValuesChanged} → (standstill?) → rematerialize(id, seq)
 *     → resolveBaked(ref, { overrides })  — the variant bake, cached per InputHash
 *     → the planner swaps the instance in place (old one stays until the new is ready)
 *
 * Undo / redo replay the `setField` inverse / forward, so they arrive here too.
 * Every rematerialisation carries a sequence number per placement; a request
 * overtaken by a newer one is dropped (§2.6 "Sequenznummer").
 *
 * The generator never runs while the simulation runs (§2.6a): the value is
 * written at once (inspector, save), the geometry follows at the next
 * standstill.
 *
 * Loaded by dynamic import only (the command impl, a copy of a parametric
 * placement).
 */

import { parametricStoreFor } from '../../core/editor/rv-parametric-edit-store';
import type { Object3D } from 'three';
import type { RVViewer } from '../../core/rv-viewer';
import {
  PARAMETRIC_BUILT_KEY,
  PARAMETRIC_COMPONENT_TYPE,
  canRegenerate,
  stampParametricBuiltKey,
  normalizeValues,
  onParametricValuesChanged,
  parseParametricComponent,
  parametricRequestsOf,
  canonicalRequestKey,
  type ParamValue,
  type StandstillView,
} from '../../core/engine/rv-parametric-component';
import { getAssetOverrides, overrideAddressOf, type AssetOverrides, type ComponentPatch } from '../../core/engine/rv-asset-reference';
import { getNodeId } from '../../core/engine/rv-node-id';
import { getActiveEditTarget } from '../../core/hmi/rv-edit-target';
import { clearProblem, reportProblem } from '../../core/hmi/problems-store';
import { clearVariantBudgetProblem, reportVariantBudgetProblem } from '../../core/engine/rv-variant-budget-problems';
import type { LayoutPlannerPlugin } from './index';

/** Problem code of a placement whose variant could not be built. */
export const PROBLEM_PLACEMENT_PARAMS = 'parametric-placement-failed';

const BUILT_KEY = PARAMETRIC_BUILT_KEY;

// ─── Families of a placement ──────────────────────────────────────────────

export interface PlacementFamily {
  node: Object3D;
  nodeId: string;
  /** Path of the family node relative to the placement root ('' = the root). */
  relPath: string;
}

function relPathOf(root: Object3D, node: Object3D): string {
  const names: string[] = [];
  for (let n: Object3D | null = node; n && n !== root; n = n.parent) names.unshift(n.name);
  return names.join('/');
}

/** The parametric families of a placement (nested placements excluded — they own their values). */
export function familiesOfPlacement(root: Object3D): PlacementFamily[] {
  const out: PlacementFamily[] = [];
  const visit = (n: Object3D): void => {
    if (n !== root && n.userData?._layoutNestedOf !== undefined) return;
    const pc = n.userData?.realvirtual?.[PARAMETRIC_COMPONENT_TYPE];
    const id = getNodeId(n);
    if (pc && id) out.push({ node: n, nodeId: id, relPath: relPathOf(root, n) });
    for (const c of n.children) visit(c);
  };
  visit(root);
  return out;
}

function liveValuesOf(node: Object3D): Record<string, unknown> | undefined {
  const pc = node.userData?.realvirtual?.[PARAMETRIC_COMPONENT_TYPE] as { Values?: Record<string, unknown> } | undefined;
  return pc?.Values;
}

/**
 * `AssetOverrides` of a placement with the LIVE family values folded in.
 * `parametricOnly` drops every other override (a copy carries the values, not
 * the source's other patches — those were never copied).
 */
export function liveParametricOverrides(root: Object3D, parametricOnly = false): AssetOverrides | null {
  const families = familiesOfPlacement(root);
  const saved = parametricOnly ? null : getAssetOverrides(root);
  const byAddress: Record<string, ComponentPatch> = { ...(saved?.byAddress ?? {}) };
  let any = false;
  for (const f of families) {
    const values = liveValuesOf(f.node);
    if (!values) continue;
    const key = overrideAddressOf(f.nodeId);
    const slot: ComponentPatch = { ...(byAddress[key] ?? {}) };
    slot[PARAMETRIC_COMPONENT_TYPE] = { ...(slot[PARAMETRIC_COMPONENT_TYPE] ?? {}), Values: { ...values } };
    byAddress[key] = slot;
    any = true;
  }
  if (!any && !saved) return null;
  return {
    byAddress,
    ...(saved?.legacyByPath ? { legacyByPath: saved.legacyByPath } : {}),
  };
}

/** A private override copy for a preview; no write/listener/op is involved. */
export function previewOverrides(root: Object3D, node: Object3D, values: Readonly<Record<string, unknown>>): AssetOverrides {
  const id = getNodeId(node);
  const fam = familiesOfPlacement(root).find(f => f.node === node);
  if (!id || !fam) throw new Error('The parametric family is not part of this placement');
  const base = liveParametricOverrides(root);
  const key = overrideAddressOf(id);
  const slot = base?.byAddress[key] ?? {};
  return { ...base, byAddress: { ...base?.byAddress, [key]: {
    ...slot, [PARAMETRIC_COMPONENT_TYPE]: {
      ...slot[PARAMETRIC_COMPONENT_TYPE], Values: normalizeRequest(fam, values),
    },
  } } };
}


// ─── Rematerialisation (sequence numbers) ─────────────────────────────────

interface PlannerHost {
  planner: LayoutPlannerPlugin;
  viewer: RVViewer;
}

// Placement ids are only unique inside their document session.
const documentScopes = new WeakMap<object, number>();
let nextDocumentScope = 0;
function placementKey(viewer: RVViewer, id: string): string {
  const document = viewer.currentModelRoot ?? getActiveEditTarget().documentKey ?? viewer;
  let scope = documentScopes.get(document);
  if (scope === undefined) { scope = ++nextDocumentScope; documentScopes.set(document, scope); }
  return JSON.stringify([scope, id]);
}

const requestGuards = new Map<string, { current: () => boolean; run?: ParametricRunOptions; recording?: boolean }>();
const latestSeq = new Map<string, number>();
const chains = new Map<string, Promise<void>>();
let seqCounter = 0;
const deferredIds = new Map<string, PlannerHost & { id: string; current: () => boolean; cancel: () => void }>();
let deferTimer: ReturnType<typeof setInterval> | null = null;
const DEFER_POLL_MS = 500;

export type RematerializeOutcome = 'applied' | 'unchanged' | 'superseded' | 'gone' | 'failed';

/** Queue a rematerialisation of placement `id`; resolves when THIS request settled. */
export function rematerialize(host: PlannerHost, id: string, run?: ParametricRunOptions): Promise<RematerializeOutcome> {
  const key = placementKey(host.viewer, id);
  const document = getActiveEditTarget().documentKey;
  const modelRoot = host.viewer.currentModelRoot;
  const openId = host.viewer.documentOpenId;
  const request = requestGuards.get(key);
  // Interactive work shares cancellation, never the command's error/consent policy.
  run ??= request?.run ? { signal: request.run.signal } : undefined;
  const current = () => !run?.signal?.aborted && (request?.current() ?? true)
    && getActiveEditTarget().documentKey === document && host.viewer.currentModelRoot === modelRoot && (!run?.requestedByCommand || host.viewer.documentOpenId === openId);
  const seq = ++seqCounter;
  latestSeq.set(key, seq);
  let outcome: RematerializeOutcome = 'superseded';
  const prev = chains.get(key) ?? Promise.resolve();
  const step = awaitParametricRequest(prev.then(async () => {
    checkParametricRequest(run?.signal);
    outcome = current() ? await runRematerialize(host, id, key, seq, current, run) : 'superseded';
    if (latestSeq.get(key) === seq && outcome !== 'superseded') {
      const root = host.planner.getPlacedRootById(id);
      if (root) for (const fam of familiesOfPlacement(root)) {
        const store = parametricStoreFor(host.viewer, fam.node, document);
        if (!current()) store.cancel();
        else store.settle({ status: outcome }, liveValuesOf(fam.node) ?? {});
      }
    } }), run?.signal);
  const tail = step.catch(() => { /* reported inside */ });
  trackPlacementLoadWork(host.viewer, tail);
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return step.then(() => outcome, e => {
    rethrowNativeConsent(e);
    if (run?.requestedByCommand) throw e;
    return 'failed' as const;
  });
}

async function runRematerialize(host: PlannerHost, id: string, key: string, seq: number, current: () => boolean, run?: ParametricRunOptions): Promise<RematerializeOutcome> {
  if (latestSeq.get(key) !== seq) return 'superseded';
  const root = host.planner.getPlacedRootById(id);
  if (!root) return 'gone';
  const overrides = liveParametricOverrides(root);
  const variantKey = canonicalRequestKey(parametricRequestsOf(overrides));
  const problemId = `${PROBLEM_PLACEMENT_PARAMS}:${id}`;
  if (root.userData[BUILT_KEY] === variantKey) {
    clearVariantBudgetProblem(id);
    return 'unchanged';
  }
  try {
    const ok = await host.planner.rematerializePlacement(id, overrides, () => latestSeq.get(key) === seq && current(), run);
    if (run?.requestedByCommand) {
      checkParametricRequest(run.signal);
      if (!current()) return 'superseded';
    }
    if (!ok) return latestSeq.get(key) === seq && current() ? 'gone' : 'superseded';
    const fresh = host.planner.getPlacedRootById(id);
    if (fresh) stampParametricBuiltKey(fresh, overrides);
    clearProblem(problemId);
    clearVariantBudgetProblem(id);
    return 'applied';
  } catch (e) {
    checkParametricRequest(run?.signal);
    if (!current() || latestSeq.get(key) !== seq) return 'superseded';
    rethrowNativeConsent(e);
    const code = (e as { code?: string })?.code ?? PROBLEM_PLACEMENT_PARAMS;
    const nodePath = host.viewer.registry?.getPathForNode(root) ?? undefined;
    if (reportVariantBudgetProblem(id, e, nodePath)) clearProblem(problemId);
    else {
      clearVariantBudgetProblem(id);
      reportProblem({
        id: problemId, severity: 'error', code,
        title: `Parametric placement could not be rebuilt (${code})`,
        detail: `${e instanceof Error ? e.message : String(e)} — the previous variant is kept.`,
        nodePath,
      });
    }
    if (run?.requestedByCommand) throw e;
    return 'failed';
  }
}

/** Placements whose new values wait for the next standstill. */
export function getDeferredPlacements(): string[] {
  return [...deferredIds.values()].map((host) => host.id);
}

function defer(host: PlannerHost, id: string): void {
  const document = getActiveEditTarget().documentKey;
  const root = host.viewer.currentModelRoot;
  const placed = host.planner.getPlacedRootById(id);
  const stores = placed ? familiesOfPlacement(placed).map((fam) => parametricStoreFor(host.viewer, fam.node, document)) : [];
  const cancel = () => { for (const store of stores) store.cancel(); };
  deferredIds.set(placementKey(host.viewer, id), { ...host, id, cancel, current: () => getActiveEditTarget().documentKey === document && host.viewer.currentModelRoot === root });
  if (!deferTimer) deferTimer = setInterval(() => { void flushDeferredPlacements(); }, DEFER_POLL_MS);
}

/** Apply every deferred placement whose viewer is at a standstill. */
export async function flushDeferredPlacements(): Promise<RematerializeOutcome[]> {
  const out: RematerializeOutcome[] = [];
  for (const [key, host] of [...deferredIds]) {
    const id = host.id;
    if (!host.current()) { host.cancel(); deferredIds.delete(key); continue; }
    if (!canRegenerate(host.viewer as unknown as StandstillView)) continue;
    deferredIds.delete(key);
    try { out.push(await rematerialize(host, id)); }
    catch { out.push('failed'); } // A cancelled/refused placement must not stop the flush.
  }
  if (deferredIds.size === 0 && deferTimer) { clearInterval(deferTimer); deferTimer = null; }
  return out;
}

/** Drop every deferred placement (tests, document change). */
export function clearDeferredPlacements(): void {
  for (const host of deferredIds.values()) host.cancel();
  deferredIds.clear();
  if (deferTimer) { clearInterval(deferTimer); deferTimer = null; }
}

/**
 * The placement `node` belongs to: the planner's own lookup first
 * (`findPlacedAncestor` — the id `layout.setParams` accepts, same as the
 * inspector mask), else the `_layoutId` record root. Exported for tests.
 */
export function placementIdAbove(
  node: Object3D,
  planner?: { findPlacedAncestor?(n: Object3D): { id: string; root: Object3D } | null } | null,
): string | null {
  const hit = planner?.findPlacedAncestor?.(node) ?? null;
  if (hit) return hit.id;
  for (let n: Object3D | null = node; n; n = n.parent) {
    if (typeof n.userData?._layoutId === 'string') return n.userData._layoutId as string;
  }
  return null;
}

/** Last outcome per placement from the values listener (the command awaits it). */
const lastRun = new Map<string, Promise<RematerializeOutcome | 'deferred'>>();

/** THE listener: a write to `ParametricComponent.Values` inside a placement. */
export function handleValuesChanged(viewer: RVViewer, nodePath: string): void {
  const node = viewer.registry?.getNode(nodePath);
  if (!node) return;
  const planner = viewer.getPlugin?.<LayoutPlannerPlugin>('layout-planner');
  if (!planner) return;
  const id = placementIdAbove(node, planner);
  if (!id) return;
  // A command starts its own rebuild explicitly after recording the Values op.
  if (requestGuards.get(placementKey(viewer, id))?.recording) return;
  const host = { planner, viewer };
  const store = parametricStoreFor(viewer, node);
  const draft = store.getSnapshot().busy ? store.getSnapshot().draft : liveValuesOf(node) ?? {};
  if (!canRegenerate(viewer as unknown as StandstillView)) {
    store.update({ pending: true, busy: false, error: null, draft });
    defer(host, id);
    lastRun.set(placementKey(viewer, id), Promise.resolve('deferred'));
    return;
  }
  store.update({ busy: true, pending: false, error: null, draft });
  const work = rematerialize(host, id);
  lastRun.set(placementKey(viewer, id), work);
  // Listener work is detached; inherited cancellation may still reject it.
  void work.catch(() => {});
}

let listening = false;
/** Install the values listener once (idempotent). */
export function ensureParametricPlacementListener(): void {
  if (listening) return;
  listening = true;
  onParametricValuesChanged((viewer, nodePath) => handleValuesChanged(viewer as RVViewer, nodePath));
}

/**
 * A copy of a parametric placement: record the family values of the new root
 * as routed `setField` ops (value = prev — the instance already IS that
 * variant), so the save writes them into the copy's `AssetOverrides`.
 */
export async function recordCopiedFamilyValues(viewer: RVViewer, root: Object3D): Promise<void> {
  ensureParametricPlacementListener();
  const target = getActiveEditTarget();
  if (!target.available) return;
  for (const fam of familiesOfPlacement(root)) {
    const values = liveValuesOf(fam.node);
    const path = viewer.registry?.getPathForNode(fam.node);
    if (!values || !path) continue;
    if (target.setFieldAsync) await target.setFieldAsync(path, PARAMETRIC_COMPONENT_TYPE, 'Values', { ...values }, { ...values });
    else target.setField(path, PARAMETRIC_COMPONENT_TYPE, 'Values', { ...values }, { ...values });
  }
}

// ─── The command body (layout.setParams) ──────────────────────────────────

export interface SetPlacementParamsResult {
  status: RematerializeOutcome | 'deferred';
  reason?: 'rebuild-pending';
  id: string;
  family: string;
  values: Record<string, ParamValue>;
  generatorRuns: number;
  variantBakes: number;
}

/** Resolve the one family of a placement a request targets (relPath, NodeId or the only one). */
export function pickFamily(root: Object3D, family?: string | null): PlacementFamily | { error: string } {
  const all = familiesOfPlacement(root);
  if (all.length === 0) return { error: 'placement has no parametric family (ParametricComponent)' };
  if (family) {
    const hit = all.find((f) => f.relPath === family || f.nodeId === family || f.node.name === family);
    return hit ?? { error: `no parametric family "${family}" in this placement (have: ${all.map((f) => f.relPath || '(root)').join(', ')})` };
  }
  if (all.length > 1) return { error: `placement has ${all.length} parametric families — pass family (${all.map((f) => f.relPath || '(root)').join(', ')})` };
  return all[0];
}

/** Validate + normalize the request against the family's schema. Throws with the reason. */
export function normalizeRequest(fam: PlacementFamily, values: Readonly<Record<string, unknown>>): Record<string, ParamValue> {
  const parsed = parseParametricComponent(fam.node.userData.realvirtual[PARAMETRIC_COMPONENT_TYPE]);
  if (!parsed.ok) throw new Error(`ParametricComponent is invalid: ${parsed.errors.join('; ')}`);
  return normalizeValues(parsed.value.Params, { ...(liveValuesOf(fam.node) ?? {}), ...values });
}

function sameValues(a: Readonly<Record<string, unknown>> | undefined, b: Readonly<Record<string, unknown>>): boolean {
  if (!a) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

/**
 * Set the values of one family of placement `id` (F17): ONE `setField` op
 * (undo / redo restore values AND variant through the listener), the variant
 * swap awaited. Throws with a user-facing reason on an invalid request.
 */
export async function setPlacementParams(
  viewer: RVViewer, planner: LayoutPlannerPlugin, id: string,
  values: Readonly<Record<string, unknown>>, family?: string | null,
  opts: ParametricRunOptions = {},
): Promise<SetPlacementParamsResult> {
  ensureParametricPlacementListener();
  const root = planner.getPlacedRootById(id);
  if (!root) throw new Error(`No placement "${id}". Use web_query("layout.list", {}).`);
  const fam = pickFamily(root, family);
  if ('error' in fam) throw new Error(fam.error);
  const document = getActiveEditTarget().documentKey;
  const modelRoot = viewer.currentModelRoot;
  const openId = viewer.documentOpenId;
  const store = parametricStoreFor(viewer, fam.node, document);
  const key = placementKey(viewer, id);
  if (!store.getSnapshot().busy && !store.getSnapshot().pending) store.update({ draft: { ...liveValuesOf(fam.node) } });
  latestSeq.set(key, ++seqCounter); // Invalidate an in-flight bake as soon as a newer wish arrives.
  const lifetime = opts.requestedByCommand ? parametricCommandLifetime(viewer, opts.signal, viewer.documentOpenId) : null;
  const run = lifetime ? { requestedByCommand: true, signal: lifetime.signal, allowConsentDialog: opts.allowConsentDialog,
    consentRequired: (keys: string[], reason?: string) => parametricRequestRefusal(
      reason ?? 'Parametric generator consent is required. Allow code in the viewer, then retry the command.', openId, keys) } : undefined;
  let recorded: SetPlacementParamsResult | undefined;
  const valid = () => viewer.currentModelRoot === modelRoot && getActiveEditTarget().documentKey === document
    && (!run || viewer.documentOpenId === openId);
  try { return await store.request<SetPlacementParamsResult>(values,
    valid,
    async (desired, current, signal) => {
      const request = { current, run: run ? { ...run, signal } : undefined };
      requestGuards.set(key, request);
      try { return await applyPlacementParams(viewer, planner, id, desired, fam.nodeId, current, request.run, result => { recorded = result; }); }
      finally { if (requestGuards.get(key) === request) requestGuards.delete(key); }
    },
    () => ({ status: 'superseded', id, family: fam.relPath, values: normalizeRequest(fam, values), generatorRuns: 0, variantBakes: 0 }), run?.signal);
  } catch (e) {
    // Consent or cancellation after recording leaves an accepted edit to
    // rebuild at the next standstill. Other exceptions remain errors.
    if (recorded && isNativeConsentFailure(e)) {
      if (valid()) {
        defer({ planner, viewer }, id);
        store.update({ busy: false, pending: true, error: null });
      }
      return recorded;
    }
    throw e;
  } finally { lifetime?.dispose(); }
}

async function applyPlacementParams(
  viewer: RVViewer, planner: LayoutPlannerPlugin, id: string,
  values: Readonly<Record<string, unknown>>, family: string,
  requestCurrent: () => boolean, run: ParametricRunOptions | undefined,
  onRecorded: (result: SetPlacementParamsResult) => void,
): Promise<SetPlacementParamsResult> {
  const root = planner.getPlacedRootById(id);
  if (!root) throw new Error('The placement no longer exists');
  const fam = pickFamily(root, family);
  if ('error' in fam) throw new Error(fam.error);
  const normalized = normalizeRequest(fam, values);
  if (fam.node.userData.realvirtual?.ParametricComponent?.Runtime === 'Three') {
    const definition = fam.node.userData.realvirtual.ParametricComponent;
    const openId = viewer.documentOpenId, openingRoot = viewer.currentModelRoot;
    const current = () => (!run || requestCurrent()) && viewer.documentOpenId === openId && viewer.currentModelRoot === openingRoot;
    // Values are not supplied code. Ask for this stored definition before its op.
    const { intakeNativeEdit } = await import('../../core/engine/rv-native-edit-intake');
    if (!current()) throw new Error('The editing document changed');
    await intakeNativeEdit(openId, definition, { nativeCodeSource: 'bytes' }, current, [fam.node.name]);
    if (!current()) throw new Error('The editing document changed');
  }
  const cache = planner.placements.modelCache;
  const before = cache.getParametricStats();
  const prev = liveValuesOf(fam.node);
  const base = { id, family: fam.relPath, values: normalized };
  const rebuildPending = (): SetPlacementParamsResult => {
    const after = cache.getParametricStats();
    return { ...base, status: 'deferred', reason: 'rebuild-pending',
      generatorRuns: after.generatorRuns - before.generatorRuns, variantBakes: after.variantBakes - before.variantBakes };
  };
  if (sameValues(prev, normalized)) {
    const outcome = await rematerialize({ planner, viewer }, id, run); // heals a stale instance, else 'unchanged'
    return { ...base, status: outcome, generatorRuns: 0, variantBakes: 0 };
  }
  // A command resolves consent before its document op; a refusal records nothing.
  // Cached variants need no consent, including when the command came from the UI.
  if (run?.requestedByCommand && canRegenerate(viewer as unknown as StandstillView)) {
    await planner.resolveParametricPreview(fam.node, normalized, run);
  }
  const nodePath = viewer.registry?.getPathForNode(fam.node) ?? null;
  if (!nodePath) throw new Error('the family node is not registered');
  const target = getActiveEditTarget();
  checkParametricRequest(run?.signal);
  if (run && !requestCurrent()) throw new Error('The editing document changed');
  if (!target.available) throw new Error('no edit target — the values cannot be recorded');
  lastRun.delete(placementKey(viewer, id));
  const request = requestGuards.get(placementKey(viewer, id));
  if (request && run?.requestedByCommand) request.recording = true;
  try {
    if (target.setFieldAsync) await target.setFieldAsync(nodePath, PARAMETRIC_COMPONENT_TYPE, 'Values', { ...normalized }, prev, run ? { signal: run.signal, isCurrent: requestCurrent,
      onRecorded: () => onRecorded(rebuildPending()) } : undefined);
    else target.setField(nodePath, PARAMETRIC_COMPONENT_TYPE, 'Values', { ...normalized }, prev);
  } finally { if (request) request.recording = false; }
  // Older/custom targets may not expose the document's onRecorded callback.
  if (run) onRecorded(rebuildPending());
  checkParametricRequest(run?.signal);
  if (run && !requestCurrent()) throw new Error('The editing document changed');
  // Commands rebuild explicitly; interactive writes reuse the listener's work.
  const rebuild = lastRun.get(placementKey(viewer, id)) ?? (canRegenerate(viewer as unknown as StandstillView)
    ? rematerialize({ planner, viewer }, id, run)
    : (defer({ planner, viewer }, id), Promise.resolve('deferred' as const)));
  const status = await rebuild;
  const after = cache.getParametricStats();
  return {
    ...base, status,
    generatorRuns: after.generatorRuns - before.generatorRuns,
    variantBakes: after.variantBakes - before.variantBakes,
  };
}
