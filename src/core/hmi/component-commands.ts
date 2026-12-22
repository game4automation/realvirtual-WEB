// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { nativeDefinition } from '../engine/rv-native-code-probe';
import { whenDocumentSettled } from './rv-bind-queue';
import { commandRegistry, type CommandImpl, type CommandRegistry } from './rv-command-registry';
import { ensureEditorCommandsRegistered } from './editor-command-descriptors';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { signalCommentRefusal } from '../engine/rv-signal-comment';
import { componentFieldErrors, componentFieldRefusal, enumGateRefusal, fieldWriteRefusalOf, getFieldDescriptor, isFieldDisplayReadonly, getStructItemFields, type FieldWriteContext } from '../engine/rv-component-registry';
import { canonicalFieldNameOf } from '../engine/rv-component-schema-info';
import { stringConstraintRejection } from '../engine/rv-string-constraints.mjs';
import { buildStringConstraintIndex } from '../engine/rv-string-constraint-index.mjs';
import odt from '../../../schema/v1/rv-odt.structure.json';
import { fieldMetaOf } from '../engine/rv-field-meta';
import { isComponentReference } from '../engine/rv-node-path-rewrite.mjs';
import { ERR_EDITOR_ACTIVATING, ERR_DOCUMENT_CHANGED } from '../editor/rv-editor-guard-core';
import type { RvExtrasEditorPlugin } from './rv-extras-editor';
import { bindEditTarget, getActiveEditTarget, getActivePersistenceTarget } from './rv-edit-target';
import { ensureConnectionCommandsRegistered } from './connection-commands';
import { ensureSceneSettingsCommandsRegistered } from './scene-settings-commands';
import { ensureMUDataEditCommandsRegistered } from './mu-data-edit-commands';
import { bareStringReferenceRefusal } from './rv-reference-field';
import { componentMutationRefusal } from '../rv-view-lock-policy';
import { ensurePlacementCommandsRegistered } from './placement-commands';
import './placement-write-guards';
import { registerToolChangeWriteRules, registerToolSocketWriteRules } from './rv-robot-tool-socket-rule';
import { registerFieldCandidateCheck } from '../engine/rv-field-candidate-checks';
import { placementWriteGuard } from './placement-write-loader';
import { registerWorkObjectHomeWriteRule } from './rv-workobject-home-rule';

registerToolSocketWriteRules(registerFieldCandidateCheck);
registerToolChangeWriteRules(registerFieldCandidateCheck);
registerWorkObjectHomeWriteRule();

interface SetFieldsArgs { path: string; type: string; props: string }

/** Validate a single value without inspecting unrelated stored fields. */
export function descriptorRejection(d: NonNullable<ReturnType<typeof fieldMetaOf>>, value: unknown): string | null {
  if (value === null && (d.nullable || d.type === 'componentRef' || d.refType)) return null;
  switch (d.type) {
    case 'json':
      if (value === null) return 'Expected a JSON value';
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'Expected a finite number';
      if (d.exclusiveMin !== undefined && value <= d.exclusiveMin) return `Must be greater than ${d.exclusiveMin}`;
      if (d.integer && !Number.isInteger(value)) return 'Expected an integer';
      if (d.options && !d.options.includes(value)) return `Allowed values: ${d.options.join(', ')}`;
      if (d.unsetValue !== undefined && value === d.unsetValue) return null;
      if (d.min !== undefined && value < d.min) return `Minimum is ${d.min}`;
      if (d.max !== undefined && value > d.max) return `Maximum is ${d.max}`;
      break;
    case 'string':
      if (typeof value !== 'string') return 'Expected string';
      return stringConstraintRejection(d, value);
    case 'boolean':
      // An absent optional boolean is unset; the editor commits null as field removal.
      if (value == null && d.unsetLabel !== undefined && d.default === undefined) return null;
      if (typeof value !== d.type) return `Expected ${d.type}`;
      break;
    case 'enum':
      if (!d.enumMap || !Object.prototype.hasOwnProperty.call(d.enumMap, String(value))) return 'Expected a schema enum value';
      return enumGateRefusal(d.enumGates, value);
    case 'componentRef':
      if (value !== null && !isComponentReference(value)) return 'Expected a ComponentReference object or null';
      break;
    case 'componentRefArray':
      if (!Array.isArray(value) || !value.every(isComponentReference)) return 'Expected an array of ComponentReference objects';
      break;
    case 'vector3': {
      const v = value as Record<string, unknown> | null;
      if (!v || !['x', 'y', 'z'].every(k => typeof v[k] === 'number' && Number.isFinite(v[k]))) return 'Expected a Vector3 object with finite x, y, z';
      break;
    }
    case 'vector2': {
      // plan-2333: both components finite and inside the declared bounds.
      const v = value as Record<string, unknown> | null;
      if (!v || typeof v !== 'object' || !['x', 'y'].every(k => typeof v[k] === 'number' && Number.isFinite(v[k]))) return 'Expected a Vector2 object with finite x, y';
      for (const k of ['x', 'y'] as const) {
        const n = v[k] as number;
        if (d.min !== undefined && n < d.min) return `Minimum of ${k} is ${d.min}`;
        if (d.max !== undefined && n > d.max) return `Maximum of ${k} is ${d.max}`;
        if (d.exclusiveMin !== undefined && n <= d.exclusiveMin) return `Must be greater than ${d.exclusiveMin} for ${k}`;
        if (d.integer && !Number.isInteger(n)) return `Expected an integer for ${k}`;
      }
      break;
    }
  }
  return null;
}

/** The inspector's field metadata, including instance fields and signal slots. */
export function fieldRejection(type: string, field: string, value: unknown, data: Record<string, unknown>, context?: FieldWriteContext, options?: { ownedWriter: boolean }): string | null {
  if (field === 'Comment' && /^PLC(Input|Output)(Bool|Int|Float|Text)(?:_\d+)?$/.test(type)) {
    const refusal = signalCommentRefusal(value, data.Comment);
    if (refusal) return refusal;
  }
  if (type === 'AssetOverrides') {
    const refusal = componentFieldRefusal(type, data, { [field]: value }, '', context);
    if (refusal) return refusal;
  }
  let d: ReturnType<typeof fieldMetaOf>;
  try {
    d = fieldMetaOf(type, field, data);
  } catch {
    // Failed metadata lookup is treated like a missing field.
    d = undefined;
  }
  if (!d) return `Unknown field "${field}" on ${type}`;
  if (isFieldDisplayReadonly(d)) return `Field "${field}" is read-only`;
  // Only a row dispatching its explicit owner command may skip the generic ownership refusal.
  const owned = options?.ownedWriter ? null : fieldWriteRefusalOf(type.replace(/_\d+$/, ''), field);
  if (owned) return owned;
  // A row's explicit owner command validates removal (null); generic setFields
  // still refuses owned fields above. The schema describes stored values only.
  if (options?.ownedWriter && value === null) return null;
  const reason = descriptorRejection(d, value);
  if (reason) return reason;
  if (value === null && (d.nullable || d.type === 'componentRef' || d.refType)) return null;
  if (d.type !== 'json') return null;
  return structListRejection(type, field, value);
}

/** Validate the complete candidate list, including unchanged entries. */
export function structListRejection(type: string, field: string, value: unknown): string | null {
  field = canonicalFieldNameOf(type, field);
  let fields: ReturnType<typeof getStructItemFields>;
  try {
    fields = getStructItemFields(type, field);
  } catch {
    // Item mapping can fail on unions; preserve the opaque JSON write path.
    // Constrained strings still use the raw index when a sibling cannot map.
    const list = buildStringConstraintIndex(odt).get(type.replace(/_\d+$/, ''))?.lists.find(list => list.name === field);
    if (list && Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const row = value[i];
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        for (const item of list.itemFields) {
          const name = [item.name, ...item.aliases].find(name => Object.hasOwn(row, name));
          if (name === undefined || typeof row[name] !== 'string') continue;
          const reason = stringConstraintRejection(item, row[name]);
          if (reason) return `${field}[${i}].${item.name}: ${reason}`;
        }
      }
    }
    return null;
  }
  if (fields) {
    if (!Array.isArray(value)) return 'Expected an array of struct objects';
    const referenceRefusal = bareStringReferenceRefusal(type, field, value);
    if (referenceRefusal) return referenceRefusal;
    for (let i = 0; i < value.length; i++) {
      const row = value[i];
      if (!row || typeof row !== 'object' || Array.isArray(row)) return `${field}[${i}]: Expected a struct object`;
      for (const [name, desc] of Object.entries(fields)) {
        // Absent optional properties are not writes; validate every supplied subfield.
        if (!Object.prototype.hasOwnProperty.call(row, name)) continue;
        const refusal = descriptorRejection(desc, row[name]);
        if (refusal) return `${field}[${i}].${name}: ${refusal}`;
      }
    }
  }
  return null;
}

export const componentSetFields: CommandImpl<SetFieldsArgs> = {
  enabled: ({ viewer }) => {
    if (!viewer) return { reason: 'No viewer' };
    const refusal = componentMutationRefusal();
    if (refusal) return { reason: refusal };
    if (viewer.modes?.activeMode === 'editor' && getActiveAssetContext()?.viewer !== viewer) {
      return { reason: ERR_EDITOR_ACTIVATING };
    }
    return true;
  },
  resolveArgs: (_ctx, a) => ({ path: a.path, type: a.type, props: a.props }),
  run: async (ctx, { path, type, props }) => {
    const refusal = componentMutationRefusal();
    if (refusal) return { ok: false, reason: refusal };
    let parsed: unknown;
    try { parsed = JSON.parse(props); }
    catch { return { error: 'props must be a JSON object string, e.g. {"TargetSpeed": 500}' }; }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { error: 'props must be a JSON object' };
    // Owned fields are written only by their command: refuse the whole call before any write, in the usual result shape.
    const owned = Object.keys(parsed).flatMap(field => {
      const reason = fieldWriteRefusalOf(type.replace(/_\d+$/, ''), canonicalFieldNameOf(type, field));
      return reason ? [{ field, reason }] : [];
    });
    if (owned.length) return { path, type, applied: {}, rejected: owned };
    // Preflight the entire command before any field can mutate the document.
    const referenceRejections = Object.entries(parsed).flatMap(([field, value]) => {
      // Top-level reference fields keep their per-field refusal below; only nested struct-list references block the whole command.
      try {
        if (!getStructItemFields(type, field)) return [];
      } catch {
        // Unmappable lists are checked for constrained strings by fieldRejection below.
        return [];
      }
      const reason = bareStringReferenceRefusal(type, field, value);
      return reason ? [{ field, reason }] : [];
    });
    if (referenceRejections.length) return { path, type, applied: {}, rejected: referenceRejections };
    const opening = { root: ctx.viewer.currentModelRoot, id: ctx.viewer.documentOpenId, active: getActiveAssetContext(), mode: ctx.viewer.modes?.activeMode };
    const guard = placementWriteGuard(type, ctx.viewer.registry?.getNode(path)?.userData.realvirtual?.[type], parsed as Record<string, unknown>);
    if (guard) {
      await guard;
      if (ctx.viewer.currentModelRoot !== opening.root || ctx.viewer.documentOpenId !== opening.id
        || getActiveAssetContext() !== opening.active || ctx.viewer.modes?.activeMode !== opening.mode || ctx.isCurrent?.() === false) return { error: ERR_DOCUMENT_CHANGED };
    }
    const active = getActiveAssetContext();
    const doc = ctx.viewer.modes?.activeMode === 'editor' && active?.viewer === ctx.viewer ? active.doc : null;
    const overlay = ctx.viewer.getPlugin<RvExtrasEditorPlugin>('rv-extras-editor');
    const data = ctx.viewer.registry?.getNode(path)?.userData?.realvirtual?.[type] as Record<string, unknown> | undefined;
    const node = ctx.viewer.registry?.getNode(path);
    const errors = data ? componentFieldErrors(type, data, parsed as Record<string, unknown>, path,
      node && ctx.viewer.registry ? { registry: ctx.viewer.registry, node } : undefined) : undefined;
    if (errors && Object.keys(errors).length) return { path, type, applied: {},
      rejected: Object.entries(errors).map(([field, reason]) => ({ field, reason })) };
    const acceptedCandidate = errors !== undefined;
    const applied: Record<string, unknown> = {};
    const rejected: { field: string; reason: string }[] = [];
    const valid: [string, unknown][] = [];
    const fieldData = acceptedCandidate ? { ...data, ...parsed as Record<string, unknown> } : data;
    for (const [field, value] of Object.entries(parsed)) {
      const reason = data ? fieldRejection(type, field, value, fieldData!) : `No component "${type}" on ${path}`;
      if (reason) rejected.push({ field, reason }); else valid.push([field, value]);
    }
    if (acceptedCandidate && rejected.length) return { path, type, applied: {}, rejected };
    if (type === 'ParametricComponent' && valid.some(([field]) => field === 'Code' || field === 'Runtime')) {
      const openId = ctx.viewer.documentOpenId, root = ctx.viewer.currentModelRoot;
      const effective = { ...data, ...Object.fromEntries(valid) };
      // Validate the program the atomic patch actually writes. Apply Code before
      // enabling Three, and disable Three before replacing Sandbox code: no
      // temporary Code/Runtime pair becomes another admission or request.
      if (nativeDefinition(effective)) {
        const current = () => ctx.viewer.documentOpenId === openId && ctx.viewer.currentModelRoot === root && ctx.isCurrent?.() !== false;
        const { intakeNativeEdit } = await import('../engine/rv-native-edit-intake');
        if (!current()) throw new Error('The editing document changed');
        await intakeNativeEdit(openId, effective, { nativeCodeSource: ctx.nativeCodeSource }, current, [ctx.viewer.registry?.getNode(path)?.name ?? path]);
        if (!current()) throw new Error('The editing document changed');
      }
      const order = (field: string) => field === 'Runtime' ? (effective.Runtime === 'Sandbox' ? 0 : 2) : field === 'Code' ? 1 : 3;
      valid.sort(([a], [b]) => order(a) - order(b));
    }
    if (!doc && getActivePersistenceTarget() === 'variant') {
      const target = getActiveEditTarget();
      const refusal = rejected[0];
      if (refusal) return { ok: false, reason: refusal.reason };
      if (!target.setFieldAsync) return { ok: false, reason: 'Active variant target cannot confirm field writes' };
      for (const [field, value] of valid) {
        const verdict = target.trySetField?.(path, type, field, value);
        if (verdict && !verdict.ok) return { ok: false, reason: verdict.reason };
      }
      try {
        await target.withTransaction('Set fields', async () => {
          for (const [field, value] of valid) {
            await target.setFieldAsync!(path, type, field, value, data?.[field]);
            applied[field] = value;
          }
        });
      } catch (reason) {
        return { ok: false, reason: reason instanceof Error ? reason.message : String(reason) };
      }
      return { path, type, applied, rejected };
    }
    if (!doc && !overlay) return { error: 'Extras editor not available' };
    if (doc && valid.length) {
      ensureEditorCommandsRegistered();
      // Call the implementation directly: one outer command/macro line, while retaining
      // setField's authoring guard, awaited document write and reference-aware read-back.
      const impl = await commandRegistry.get('editor.setField')!.impl() as CommandImpl | null;
      if (!impl) return { error: 'Editor not available' };
      if (getActiveAssetContext() !== active || ctx.viewer.modes?.activeMode !== 'editor') {
        return { error: ERR_DOCUMENT_CHANGED };
      }
      const editorCtx = { ...ctx, doc };
      await doc.withTransaction('Set fields', async () => {
        for (const [field, value] of valid) {
          const args = { path, componentType: type, fieldName: field, valueJson: JSON.stringify(value) };
          const enabled = impl.enabled(editorCtx, args);
          if (enabled !== true) { rejected.push({ field, reason: enabled.reason }); continue; }
          await impl.run(editorCtx, args);
          applied[field] = value;
        }
      });
      await whenDocumentSettled(doc);
    } else if (!doc) {
      const activeTarget = getActiveEditTarget();
      const target = bindEditTarget(activeTarget);
      const root = ctx.viewer.currentModelRoot;
      const openId = ctx.viewer.documentOpenId;
      const mode = ctx.viewer.modes?.activeMode;
      const documentKey = activeTarget.documentKey;
      const check = (): void => {
        if (ctx.signal?.aborted || ctx.viewer.currentModelRoot !== root
          || ctx.viewer.documentOpenId !== openId || getActiveEditTarget() !== activeTarget
          || activeTarget.documentKey !== documentKey || ctx.viewer.modes?.activeMode !== mode) {
          throw new Error(ERR_DOCUMENT_CHANGED);
        }
      };
      const written: [string, unknown, unknown][] = [];
      const rollback = async (): Promise<void> => {
        // Restore through the captured document even if the global target changed.
        for (const [field, prev, value] of written.splice(0).reverse()) {
          if (prev === undefined) await target.unsetField(path, type, field, value);
          else await (target.setFieldAsync
            ? target.setFieldAsync(path, type, field, prev, value)
            : target.setField(path, type, field, prev, value));
          if (data) { if (prev === undefined) delete data[field]; else data[field] = prev; }
        }
      };
      try {
        check();
        await target.withTransaction('Set fields', async () => {
          try {
            for (const [field, value] of valid) {
              check();
              const prev = structuredClone(data?.[field]);
              const verdict = target.trySetField?.(path, type, field, value);
              if (verdict && !verdict.ok) { rejected.push({ field, reason: verdict.reason }); continue; }
              let settled: Promise<void> | undefined;
              if (!overlay!.updateOverlayField(path, type, field, value, write => { settled = write; }, target, acceptedCandidate)) {
                rejected.push({ field, reason: 'Inspector overlay refused the field write' }); continue;
              }
              await settled;
              // A refused op has nothing to roll back. Recording it before the
              // await would issue a new write for a value the document never accepted.
              written.push([field, prev, value]);
              check();
              applied[field] = value;
            }
          } catch (reason) {
            await rollback();
            throw reason;
          }
        });
        check();
      } catch (reason) {
        await rollback();
        return { ok: false, reason: reason instanceof Error ? reason.message : String(reason) };
      }
    }
    return { path, type, applied, rejected };
  },
};

const registered = new WeakSet<CommandRegistry>();
export function ensureComponentCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  ensurePlacementCommandsRegistered(registry);
  ensureConnectionCommandsRegistered(registry);
  ensureSceneSettingsCommandsRegistered(registry);
  ensureMUDataEditCommandsRegistered(registry);
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register({
    id: 'component.addRoot', label: 'Add root component', undoLabel: 'Add root component',
    readOnly: false, macro: true, scope: 'none', available: true, unavailableReason: '',
    argsSchema: { path: 'string', type: 'string', props: 'string' },
    impl: async () => (await import('./root-component-add-command')).addRootComponent,
  });
  registry.register({
    id: 'component.setFields', label: 'Set fields', undoLabel: 'Set fields',
    readOnly: false, macro: true, scope: 'none', available: true, unavailableReason: 'Not available',
    argsSchema: { path: 'string', type: 'string', props: 'string' },
    eagerImpl: componentSetFields, impl: () => Promise.resolve(componentSetFields),
  });
}
