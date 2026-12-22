// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Class B: loaded only by reference.storeAsAddress. One captured document,
 * one transaction, and the same field writer as component.setFields. */
import type { Object3D } from 'three';
import { commandRegistry, CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import { ensureEditorCommandsRegistered } from './editor-command-descriptors';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { bindEditTarget, getActiveEditTarget } from './rv-edit-target';
import { componentSetFields, fieldRejection } from './component-commands';
import { isEphemeralField } from './rv-value-resolver';
import { componentFieldErrors } from '../engine/rv-component-registry';
import { auditReferences, forEachStoredReference, describeReferenceLocation, type StoredReference } from '../engine/rv-reference-audit';
import { exactPlacedAddress } from '../engine/rv-placed-path-address';
import { storedReadOptions } from '../engine/rv-carried-root-keys';
import { parseNodeAddress } from '../engine/rv-node-id';
import { documentEditLockRefusal, componentMutationRefusal } from '../rv-view-lock-policy';
import { INTEGRATION_READ_ONLY_REFUSAL } from '../engine/rv-reference-integrate-read-only';

type Trail = readonly (string | number)[];
export type ReferenceStoreAddressArgs = { node: string; component: string; field: string; trail: Trail; all?: never }
  | { all: true; node?: never; component?: never; field?: never; trail?: never };
interface Leaf { node: Object3D; path: string; ref: StoredReference }
interface Patch { path: string; component: string; field: string; data: Record<string, unknown>; value: unknown }
export interface ReferenceStoreAddressResult {
  status: 'applied' | 'unchanged';
  fixed: { ref: string; from: string; to: string }[];
  skipped: { ref: string; path: string; reason: string }[];
}

function nodeAt(ctx: CommandContext, input: string): Object3D | null {
  const registry = ctx.viewer.registry;
  if (!registry) return null;
  if (!input.includes('#')) return registry.findNodeForUser(input)?.node ?? null;
  const { nodeId, occurrence } = parseNodeAddress(input);
  return registry.getNodeByAddress(nodeId, occurrence);
}

function resolveArgs(ctx: CommandContext, raw: ReferenceStoreAddressArgs): ReferenceStoreAddressArgs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected a reference location or {all:true}');
  if (raw.all === true && Object.keys(raw).length === 1) return { all: true };
  if (raw.all !== undefined || typeof raw.node !== 'string' || !raw.node.trim()
    || typeof raw.component !== 'string' || !raw.component.trim() || typeof raw.field !== 'string' || !raw.field.trim()
    || !Array.isArray(raw.trail) || !raw.trail.every(s => typeof s === 'string'
      ? s !== '' && !['__proto__', 'prototype', 'constructor'].includes(s) : Number.isSafeInteger(s) && s >= 0)
    || Object.keys(raw).some(k => !['node', 'component', 'field', 'trail'].includes(k))) {
    throw new Error('Expected {node, component, field, trail} or {all:true}');
  }
  const node = nodeAt(ctx, raw.node);
  const address = node && ctx.viewer.registry?.getAddressForNode(node);
  if (!address) throw new Error('Reference owner was not found');
  return { node: address, component: raw.component, field: raw.field, trail: [...raw.trail] };
}

function documentRefusal(ctx: CommandContext): string | null {
  const lock = documentEditLockRefusal();
  if (lock) return lock;
  if (componentMutationRefusal()) return INTEGRATION_READ_ONLY_REFUSAL.reason;
  if (!ctx.viewer.currentModelRoot || !ctx.viewer.registry || !getActiveEditTarget().available) return 'No editable document is open';
  return null;
}

function collect(ctx: CommandContext, args: ReferenceStoreAddressArgs): Leaf[] {
  const registry = ctx.viewer.registry!;
  const docOcc = registry.docOccurrenceOf(ctx.viewer.currentModelRoot!);
  const wanted = args.all ? null : nodeAt(ctx, args.node);
  const findingKey = (path: string, ref: Pick<StoredReference, 'componentType' | 'field' | 'index' | 'subPath' | 'writtenPath'>) =>
    JSON.stringify([path, describeReferenceLocation(ref), ref.writtenPath]);
  const findings = args.all ? new Set(auditReferences(registry).findings.filter(f => f.kind === 'unresolved')
    .map(f => findingKey(f.referrerPath, f))) : null;
  const leaves: Leaf[] = [];
  registry.forEachNode((path, node) => {
    if (registry.getPathForNode(node) !== path || wanted && node !== wanted) return;
    if (!args.all && node !== wanted) return;
    forEachStoredReference(node.userData.realvirtual, ref => {
      if (ref.source !== 'reference' || ref.form === 'address') return;
      const options = storedReadOptions(node, ref.componentType, ref.field, ref.stored);
      if ((options?.context?.occurrence ?? registry.docOccurrenceOf(node)) !== docOcc) return;
      if (options?.scope && !options.context) return;
      if (findings && !findings.has(findingKey(path, ref))) return;
      if (!args.all && (ref.componentType !== args.component || ref.field !== args.field
        || JSON.stringify(ref.trail ?? []) !== JSON.stringify(args.trail))) return;
      leaves.push({ node, path, ref });
    });
  });
  if (!args.all && !leaves.length) throw new Error('No stored path reference exists at this location in the active document');
  return leaves;
}

/** Copy only containers on the trail; never rewrite a sibling reference. */
function replaceLeaf(value: unknown, trail: Trail, replacement: unknown): unknown {
  if (!trail.length) return replacement;
  const [key, ...rest] = trail;
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) throw new Error('Reference trail no longer exists');
  const copy = (Array.isArray(value) ? [...value] : { ...value }) as Record<string | number, unknown>;
  copy[key] = replaceLeaf(copy[key], rest, replacement);
  return copy;
}

function throwOnRefusal(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const result = value as { ok?: boolean; status?: string; error?: unknown; reason?: string; rejected?: { reason: string }[] };
  if (result.ok === false || result.error != null || result.rejected?.length
    || ['error', 'failed', 'rejected'].includes(result.status ?? '')) {
    throw new Error(result.reason ?? result.rejected?.[0]?.reason ?? String(result.error));
  }
}

export const referenceStoreAddress: CommandImpl<ReferenceStoreAddressArgs, ReferenceStoreAddressResult> = {
  resolveArgs,
  enabled(ctx, raw) {
    const refusal = documentRefusal(ctx);
    if (refusal) return { reason: refusal };
    try { resolveArgs(ctx, raw); return true; }
    catch (error) { return { reason: error instanceof Error ? error.message : String(error) }; }
  },
  async run(ctx, raw) {
    const refusal = documentRefusal(ctx);
    if (refusal) throw new CommandError(refusal, undefined, 'disabled');
    const args = resolveArgs(ctx, raw);
    const active = getActiveEditTarget(), target = bindEditTarget(active);
    const root = ctx.viewer.currentModelRoot, openId = ctx.viewer.documentOpenId;
    const mode = ctx.viewer.modes?.activeMode, documentKey = active.documentKey;
    const assetContext = getActiveAssetContext();
    const doc = mode === 'editor' && assetContext?.viewer === ctx.viewer ? assetContext.doc : null;
    const check = () => {
      const blocked = documentRefusal(ctx);
      if (blocked) throw new Error(blocked);
      if (ctx.isCurrent?.() === false || ctx.signal?.aborted || ctx.viewer.currentModelRoot !== root
        || ctx.viewer.documentOpenId !== openId || getActiveEditTarget() !== active
        || active.documentKey !== documentKey || ctx.viewer.modes?.activeMode !== mode
        || getActiveAssetContext() !== assetContext) throw new Error('The editing document changed');
    };
    let editor: CommandImpl | null = null;
    if (mode === 'editor') {
      if (!doc || target.assetDocument !== doc) throw new Error('No editable document is open');
      ensureEditorCommandsRegistered();
      editor = await commandRegistry.get('editor.setField')!.impl() as CommandImpl | null;
      check();
      if (!editor) throw new Error('Editor not available');
    }
    if (!editor && !target.setFieldAsync) throw new Error('The active document cannot confirm field writes');
    const editorCtx = { ...ctx, doc };
    const editorArgs = ({ path, component, field, value }: Patch) => ({
      path, componentType: component, fieldName: field, valueJson: JSON.stringify(value),
    });
    const result: ReferenceStoreAddressResult = { status: 'unchanged', fixed: [], skipped: [] };
    await target.withTransaction('Store references as addresses', async () => {
      check();
      const patches = new Map<string, Patch>();
      // Resolve and validate EVERY candidate before the first write.
      for (const { node, path, ref } of collect(ctx, args)) {
        const options = storedReadOptions(node, ref.componentType, ref.field, ref.stored);
        const resolved = exactPlacedAddress(ctx.viewer.registry!, node, ref.writtenPath, options?.context);
        const label = describeReferenceLocation(ref);
        if ('reason' in resolved) { result.skipped.push({ ref: label, path: ref.writtenPath, reason: resolved.reason }); continue; }
        const key = JSON.stringify([path, ref.componentType, ref.field]);
        const data = node.userData.realvirtual[ref.componentType] as Record<string, unknown>;
        const patch = patches.get(key) ?? { path, component: ref.componentType, field: ref.field, data, value: data[ref.field] };
        patch.value = replaceLeaf(patch.value, ref.trail ?? [], {
          type: 'ComponentReference', address: resolved.address, componentType: ref.targetComponentType ?? '',
        });
        patches.set(key, patch);
        result.fixed.push({ ref: label, from: ref.writtenPath, to: resolved.address });
      }
      for (const patch of patches.values()) {
        check();
        const { path, component, field, data, value } = patch;
        const node = ctx.viewer.registry!.getNode(path)!;
        const context = { registry: ctx.viewer.registry!, node };
        const errors = componentFieldErrors(component, data, { [field]: value }, path, context);
        const reason = errors && Object.values(errors)[0]
          || fieldRejection(component, field, value, { ...data, [field]: value }, context);
        if (reason) throw new Error(reason);
        if (isEphemeralField(ctx.viewer, path, component, field)) throw new Error(`Field "${field}" is runtime state`);
        // The overlay also rejects fields below a locked LayoutObject.
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (parent.userData.realvirtual?.LayoutObject?.Locked === true) throw new Error(`LayoutObject ${ctx.viewer.registry!.getPathForNode(parent)} is locked`);
        }
        const verdict = target.trySetField?.(path, component, field, value);
        if (verdict && !verdict.ok) throw new Error(verdict.reason);
        const enabled = componentSetFields.enabled(ctx, { path, type: component, props: JSON.stringify({ [field]: value }) });
        if (enabled !== true) throw new Error(enabled.reason);
        if (editor) {
          const admitted = editor.enabled(editorCtx, editorArgs(patch));
          if (admitted !== true) throw new Error(admitted.reason);
        }
      }
      for (const patch of patches.values()) {
        check();
        const { path, component, field, data, value } = patch;
        // The same awaited target writer used by component.setFields' overlay.
        // An outer transaction owns rollback here; do not invoke setFields'
        // standalone compensation (which would itself enqueue inverse edits).
        const admitted = editor?.enabled(editorCtx, editorArgs(patch));
        if (admitted && admitted !== true) throw new Error(admitted.reason);
        const verdict = !editor && target.trySetField?.(path, component, field, value);
        if (verdict && !verdict.ok) throw new Error(verdict.reason);
        const written = editor ? await editor.run(editorCtx, editorArgs(patch))
          : await target.setFieldAsync!(path, component, field, value, structuredClone(data[field]));
        throwOnRefusal(written);
        check();
      }
    });
    if (result.fixed.length) result.status = 'applied';
    ctx.viewer.auditReferences();
    return result;
  },
};
