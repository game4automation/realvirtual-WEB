// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Base edits use document ops; variant activation remains a runtime assignment. Lazy. */
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import { getSceneStore } from './scene/scene-store-ref';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { getProjectStore } from '../project/project-store';
import { componentMutationRefusal } from '../rv-view-lock-policy';
import { currentRunLease, getColumnMigrationContext, getSceneVariantProvenance } from './rv-run-lease';
import { getAssetOverrides, getAssetReference, overrideBaseOf, recordOverrideBase } from '../engine/rv-asset-reference';
import { parseNodeAddress } from '../engine/rv-node-id';
import { overrideTargetOf } from '../ops/rv-reference-guard';
import { freshOpId, type SetFieldOp, type UnsetFieldOp } from './scene/rv-scene-edits';
import { isParamApplyBusy, runTransaction } from '../params/rv-param-apply';
import { rebuildPlacements } from '../params/rv-param-placement';
import { assertPlacementReferences, PLACEMENT_EXTERNAL_REFERENCES } from '../params/rv-param-placement-check';
import { readBaseValue, readComponentField, writeFieldOp, type FieldOp } from '../params/rv-param-field';
import type { ApplyResult } from '../params/rv-param-apply';
import { PLACEMENT_GATE_REFUSAL } from './placement-commands';

export interface PlacementSetEnabledArgs { address: string; enabled?: boolean | null }
type Edit = SetFieldOp | UnsetFieldOp;
const editWarnings = new WeakMap<Edit, string>();
type Refusal = { reason: string; details: { kind: string } };
const refuse = (kind: string, message: string): Refusal => ({ reason: `${kind}: ${message}`, details: { kind } });

function targetDocument(ctx: CommandContext) {
  const store = getSceneStore();
  if (ctx.viewer.modes?.activeMode === 'editor') {
    const active = getActiveAssetContext();
    if (!active || active.viewer !== ctx.viewer) return null;
    if (active.doc.lockOwner && active.doc.lockOwner.kind !== 'save') return null;
    return active.doc.document;
  }
  return store?.acceptsOps ? store.document : null;
}

function nodeAt(viewer: RVViewer, address: string): Object3D | null {
  const { nodeId, occurrence } = parseNodeAddress(address);
  return viewer.registry?.getNodeByAddress(nodeId, occurrence) ?? null;
}

function resolveArgs(ctx: CommandContext, a: PlacementSetEnabledArgs): PlacementSetEnabledArgs {
  const input = typeof a?.address === 'string' ? a.address.trim() : '';
  // Address lookup never falls back to a name. Typed paths use the shared input resolver once.
  const node = !input ? null : input.includes('#') ? nodeAt(ctx.viewer, input) : ctx.viewer.registry?.findNodeForUser(input)?.node;
  return { address: node ? ctx.viewer.registry!.getAddressForNode(node) ?? input : input,
    enabled: a?.enabled ?? null };
}

function refusalNow(ctx: CommandContext, a: PlacementSetEnabledArgs): Refusal | null {
  if (componentMutationRefusal()) return PLACEMENT_GATE_REFUSAL;
  if (getSceneStore()?.isTransient() || ctx.viewer.currentModelScope || getProjectStore().getBackend()?.writable === false) {
    return refuse('placement-read-only', 'Placement switches require a writable owned document.');
  }
  if (!targetDocument(ctx)) return refuse('placement-document-unavailable', 'No editable document is available, or the document is busy.');
  if (isParamApplyBusy() || currentRunLease()) return refuse('apply-in-progress', 'Another operation holds the parameter apply lock.');
  if (a.enabled !== null && a.enabled !== undefined && typeof a.enabled !== 'boolean') {
    return refuse('placement-enabled-invalid', 'enabled must be a boolean or null (reset to default).');
  }
  if (!a.address) return refuse('placement-address-required', 'An explicit placement address is required.');
  const node = a.address.includes('#') ? nodeAt(ctx.viewer, a.address) : null;
  if (!node) return refuse('placement-address-unknown', `No node exists at address '${a.address}'.`);
  const ref = getAssetReference(node);
  if (ref?.embedded) return refuse('placement-embedded-not-switchable', 'Embedded provenance does not own instanced placement content.');
  if (!ref) {
    const live = ctx.viewer.placements.placementEntries().some(entry => entry.node === node);
    return live ? refuse('placement-reference-not-authored', 'Save the live planner placement before switching it; no AssetReference has been authored yet.')
      : refuse('placement-not-reference', 'The addressed node is not a placement reference.');
  }
  if (!ctx.viewer.placements.placementEntries().some(entry => entry.node === node)) {
    return refuse('placement-not-reference', 'The reference is not managed by the placement instancer.');
  }
  return null;
}

/** One ordinary field op, including nested edits stored on the outermost placement. */
function planEdit(viewer: RVViewer, a: PlacementSetEnabledArgs): Edit | null {
  const node = nodeAt(viewer, a.address)!;
  const target = overrideTargetOf(node, viewer.currentModelRoot);
  const owner = target?.referenceNode ?? node;
  const nodePath = viewer.registry!.getPathForNode(owner)!;
  const header = { id: freshOpId(), ts: Date.now(), schemaV: 1 as const, nodePath, placementEnabledAddress: a.address,
    label: `${a.enabled === false ? 'Set' : 'Reset'} placement enabled at ${a.address}` };
  if (!target) {
    const prev = readComponentField(node, 'AssetReference', 'enabled');
    const value = a.enabled === false ? false : undefined;
    if (Object.is(prev, value)) return null;
    return value === undefined
      ? { ...header, kind: 'unsetField', componentType: 'AssetReference', fieldName: 'enabled', prev }
      : { ...header, kind: 'setField', componentType: 'AssetReference', fieldName: 'enabled', value, prev };
  }
  const prev = structuredClone(getAssetOverrides(owner)?.byAddress);
  const value = structuredClone(prev ?? {});
  const patch = value[target.address] ??= {};
  const ref = (patch.AssetReference ??= {}) as Record<string, unknown>;
  if (a.enabled == null) delete ref.enabled;
  else ref.enabled = a.enabled; // An outer override may explicitly enable an asset whose base is false.
  if (!Object.keys(ref).length) delete patch.AssetReference;
  if (!Object.keys(patch).length) delete value[target.address];
  if (JSON.stringify(prev ?? {}) === JSON.stringify(value)) return null;
  return { ...header, kind: 'setField', componentType: 'AssetOverrides', fieldName: 'byAddress', value, prev };
}

export const placementSetEnabled: CommandImpl<PlacementSetEnabledArgs> = {
  resolveArgs,
  enabled: (ctx, raw) => refusalNow(ctx, resolveArgs(ctx, raw)) ?? true,
  async run(ctx, raw) {
    const a = resolveArgs(ctx, raw), document = targetDocument(ctx);
    const refusal = refusalNow(ctx, a);
    if (refusal || !document) throw new CommandError(refusal?.reason ?? 'No editable document', refusal?.details, 'disabled');
    const root = ctx.viewer.currentModelRoot, open = ctx.viewer.documentOpenId;
    const planned: { edit?: Edit } = {};
    const result = await document.applyPlanned(() => {
      if (ctx.signal?.aborted || ctx.isCurrent?.() === false || root !== ctx.viewer.currentModelRoot
        || open !== ctx.viewer.documentOpenId || targetDocument(ctx) !== document) throw new Error('document-changed');
      const blocked = refusalNow(ctx, a);
      if (blocked) throw new CommandError(blocked.reason, blocked.details, 'disabled');
      const op = planEdit(ctx.viewer, a);
      planned.edit = op ?? undefined;
      return { op, result: { address: a.address, enabled: a.enabled, changed: op !== null } };
    });
    if (result === null) throw new Error('placement-document-unavailable: The document refused the edit.');
    const warning = planned.edit && editWarnings.get(planned.edit);
    return warning ? { ...result, warning } : result;
  },
};

/** Shared by both op executors BEFORE their generic field writers/events. Rejection prevents history commit. */
export async function applyPlacementEnabledEdit(viewer: RVViewer, op: Edit, inverse: boolean): Promise<void> {
  editWarnings.delete(op);
  if (currentRunLease()) throw new Error('apply-in-progress: Another operation holds the parameter apply lock.');
  const address = op.placementEnabledAddress!;
  const node = nodeAt(viewer, address), owner = viewer.registry?.getNode(op.nodePath);
  if (!node || !owner) throw new Error(`placement-address-unknown: '${address}' is unavailable.`);
  if (getAssetReference(node)?.embedded) throw new Error('placement-embedded-not-switchable: Embedded provenance cannot be switched.');
  const oldOwner = structuredClone(readComponentField(owner, op.componentType, op.fieldName));
  const oldOverrides = structuredClone(owner.userData.realvirtual?.AssetOverrides);
  const oldEnabled = readComponentField(node, 'AssetReference', 'enabled');
  const previousNodes = new Set<Object3D>();
  viewer.registry!.forEachNode((_path, item) => previousNodes.add(item));
  const captured: ApplyResult['captured'] = [];
  const reapplyVariantValues = (): void => {
    let changed = false;
    for (const value of getSceneVariantProvenance()?.overrides ?? []) {
      if (value.component === 'AssetReference' && value.field === 'enabled') continue;
      const target = nodeAt(viewer, value.address);
      if (!target || previousNodes.has(target)) continue;
      captured.push({ key: value, base: readBaseValue(target, value.component, value.field) });
      changed = writeFieldOp(target, { ...value, op: 'set' }) || changed;
    }
    if (changed) viewer.simulationKernel?.desControl?.()?.reconfigureFromExtras?.();
  };
  const next = inverse ? op.prev : op.kind === 'setField' ? op.value : undefined;
  const key = { address, component: 'AssetReference', field: 'enabled' };
  const switchOp: FieldOp = { ...key, op: 'unset' }; // The effective target is base + outer + the installed variant layer.
  const setEnabled = (value: unknown): void => {
    writeFieldOp(node, value === undefined ? { ...key, op: 'unset' } : { ...key, op: 'set', value: value as boolean });
    viewer.placements.refreshEnabledBase(node);
  };
  const writeOwner = (value: unknown): void => {
    if (op.componentType === 'AssetReference') { setEnabled(value); return; }
    // This is the document's outer override record, not runtime materialised content.
    const rv = owner.userData.realvirtual;
    rv.AssetOverrides = { ...rv.AssetOverrides };
    if (value === undefined) delete rv.AssetOverrides.byAddress;
    else rv.AssetOverrides.byAddress = structuredClone(value);
  };
  const open = viewer.documentOpenId, root = viewer.currentModelRoot;
  const abort = new AbortController();
  const off = viewer.on('model-cleared', () => abort.abort());
  try {
    const result = await runTransaction({ viewer, documentLoadId: () => `${viewer.documentOpenId}`,
      preflight: () => assertPlacementReferences(viewer.registry!, [address]),
      startDocument: `${open}`, signal: () => abort.signal }, async ctx => {
      try {
        if (viewer.currentModelRoot !== root) throw new Error('document-changed');
        if (op.componentType === 'AssetOverrides') recordOverrideBase(node, 'AssetReference', 'enabled',
          oldEnabled === undefined ? { has: false } : { has: true, value: oldEnabled });
        writeOwner(next);
        if (op.componentType === 'AssetOverrides') {
          const target = overrideTargetOf(node, viewer.currentModelRoot)!;
          const authored = (next as Record<string, Record<string, Record<string, unknown>>> | undefined)?.[target.address]?.AssetReference;
          const base = overrideBaseOf(node, 'AssetReference', 'enabled');
          setEnabled(authored && Object.prototype.hasOwnProperty.call(authored, 'enabled') ? authored.enabled : base?.has ? base.value : undefined);
        }
        await rebuildPlacements([switchOp], ctx);
        reapplyVariantValues();
        viewer.markRenderDirty();
        return { ok: true };
      } catch (error) {
        if (!ctx.alive()) throw error;
        writeOwner(oldOwner); setEnabled(oldEnabled);
        if (op.componentType === 'AssetOverrides') {
          if (oldOverrides === undefined) delete owner.userData.realvirtual.AssetOverrides;
          else owner.userData.realvirtual.AssetOverrides = oldOverrides;
        }
        try { await rebuildPlacements([switchOp], { ...ctx, rollingBack: true }); reapplyVariantValues(); }
        catch (rollback) { return { ok: false, error: 'placement-rollback-failed', detail: `${String(error)}; ${String(rollback)}` }; }
        return { ok: false, error: 'placement-rebuild-failed', detail: error instanceof Error ? error.message : String(error) };
      }
    });
    // As in variant apply, a late bound warning does not undo a successfully installed structure.
      if (!result.ok && result.error !== 'bound-timeout') throw new CommandError(
        result.error === PLACEMENT_EXTERNAL_REFERENCES ? result.detail!
          : `${result.error}: ${result.detail ?? 'The placement switch could not be applied.'}`, { kind: result.error });
    if (result.error === 'bound-timeout') {
      const warning = `bound-timeout: ${result.detail ?? 'The DES runner has not rebound yet.'}`;
      editWarnings.set(op, warning);
      console.warn(`[placement.setEnabled] ${address}: ${warning}`);
    }
    getColumnMigrationContext()?.store.captureRuntimeBases(captured);
  } finally { off(); }
}
