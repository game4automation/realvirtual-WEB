// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-field-override.ts — "is this field overridden?" answered the way the
 * Property Inspector answers it, for callers outside the inspector (plan-512).
 *
 * Two sources, one answer (plan-703 F7): the scene overlay's own overrides and
 * the `AssetOverrides` an enclosing reference node carries for this node. They
 * are the same idea addressed two ways — "this file changes that value". The
 * inspector's override dot unions both; the unit auto-scale's write rule must
 * see exactly what the dot shows, or it would overwrite a value the user can
 * see as their own.
 *
 * React-free and read-only.
 */

import type { RVViewer } from '../rv-viewer';
import type { RVViewerPlugin } from '../rv-plugin';
import { getOverriddenFields, type RVExtrasOverlay } from '../engine/rv-extras-overlay-store';
import {
  fieldOverrideTargetOf, overriddenFieldsOf, revertComponentOverride, writeOverride,
} from '../ops/rv-reference-guard';
import { getActiveEditTarget, getActivePersistenceTarget, inheritedFieldValueOf } from './rv-edit-target';
import { overrideBaseOf } from '../engine/rv-asset-reference';
import { signalScopeResetWouldRename } from './signal-scope-reset';
import { fieldWriteCommandOf, fieldWriteRefusalOf } from '../engine/rv-component-registry';
import { showInstruction } from './instruction-store';

const NO_FIELDS: readonly string[] = [];

interface OverlaySource extends RVViewerPlugin {
  getSnapshot(): { overlay: RVExtrasOverlay | null };
}

/**
 * Fields of `componentType` that an enclosing `AssetReference` overrides for
 * this node (plan-703 F7).
 *
 * Empty in `viewer` mode by decision 9 — not because the data is absent, but
 * because the badge is an EDIT affordance: it is clickable and it reverts. A
 * kiosk must not offer that, and hiding the control while leaving it reachable
 * would be worse than not showing it.
 */
export function referenceOverriddenFields(
  viewer: RVViewer,
  nodePath: string,
  componentType: string,
): readonly string[] {
  if (viewer.modes?.activeMode === 'viewer') return NO_FIELDS;
  const node = viewer.registry?.getNode(nodePath);
  if (!node) return NO_FIELDS;
  const target = fieldOverrideTargetOf(node, componentType, viewer.currentModelRoot ?? null);
  if (!target) return NO_FIELDS;
  return overriddenFieldsOf(target.referenceNode, target.address, componentType);
}

/**
 * Drop the instance override for one field — or, with no field, for the whole
 * component — the reference half of the inspector's Revert.
 *
 * A no-op when the node is not inside a reference, which is the common case;
 * the caller does not branch, so a Revert always means the same thing.
 *
 * Also a no-op in the ASSET EDITOR (plan-774 F1): there the Revert's
 * `unsetField` op (`RvExtrasEditorPlugin.resetField` / `resetComponent`)
 * clears the override itself — in the same undo entry, with the live value
 * back to the asset's own. Writing it here first would leave that op nothing
 * to capture, and its undo would bring back the value but not the override.
 * The same applies in the PLANNER: its scene field executor owns the live
 * override record and captures it inside the op for undo (node-identity 12).
 */
export async function revertReferenceOverride(
  viewer: RVViewer,
  nodePath: string,
  componentType: string,
  fieldName?: string,
): Promise<boolean | void> {
  if (viewer.modes.activeMode === 'viewer') return;
  const resetNode = viewer.registry?.getNode(nodePath);
  const fields = fieldName ? [fieldName] : referenceOverriddenFields(viewer, nodePath, componentType);
  const scopeFields = fields.filter(field => fieldWriteCommandOf(componentType, field) === 'signal.scopeField.set');
  const changes = Object.fromEntries(scopeFields.map(field => {
    const base = resetNode && overrideBaseOf(resetNode, componentType, field);
    return [field, base ? base.value : inheritedFieldValueOf(nodePath, componentType, field,
      resetNode?.userData.realvirtual?.[componentType]?.[field])];
  }));
  const editingTarget = getActiveEditTarget(), before = JSON.stringify(resetNode?.userData.realvirtual);
  let pairs = false;
  if (scopeFields.length) {
    try {
      pairs = await signalScopeResetWouldRename(viewer, nodePath, { [componentType]: changes });
      if (getActiveEditTarget() !== editingTarget || viewer.registry?.getNode(nodePath) !== resetNode
        || JSON.stringify(resetNode?.userData.realvirtual) !== before) throw new Error('The editing target changed during reset preflight.');
    } catch (error) {
      showInstruction({ id: 'signal-scope-reset-refused', text: String(error), anchor: { kind: 'edge', edge: 'bottom' },
        style: 'toast', autoClearAfterMs: 6000, source: 'signal-rename' });
      return false;
    }
  }
  const owned = (pairs ? scopeFields : [])
    .filter(field => fieldWriteCommandOf(componentType, field) === 'signal.scopeField.set')
    .map(field => fieldWriteRefusalOf(componentType, field)).find(Boolean);
  if (owned) {
    showInstruction({ id: 'signal-scope-reset-refused', text: `${owned}. Use the field reset instead.`,
      anchor: { kind: 'edge', edge: 'bottom' }, style: 'toast', autoClearAfterMs: 6000, source: 'signal-rename' });
    return false;
  }
  const persistenceTarget = getActivePersistenceTarget();
  if (persistenceTarget === 'asset' || persistenceTarget === 'scene') return;
  const node = viewer.registry?.getNode(nodePath);
  if (!node) return;
  const target = fieldOverrideTargetOf(node, componentType, viewer.currentModelRoot ?? null);
  if (!target) return;
  if (fieldName === undefined) {
    revertComponentOverride(target.referenceNode, target.address, componentType);
  } else {
    writeOverride(target.referenceNode, target.address, componentType, fieldName, undefined);
  }
  viewer.markRenderDirty();
}

/** Fields of `componentType` the scene overlay (rv-extras editor) overrides on `nodePath`. */
export function sceneOverlayOverriddenFields(
  viewer: RVViewer,
  nodePath: string,
  componentType: string,
): readonly string[] {
  const overlay = viewer.getPlugin?.<OverlaySource>('rv-extras-editor')?.getSnapshot().overlay;
  return overlay ? getOverriddenFields(nodePath, componentType, overlay) : NO_FIELDS;
}

/**
 * True when `componentType.field` on `nodePath` carries an override from
 * EITHER source — the same union the inspector's override dot shows. A node or
 * component that no longer exists (e.g. an undo deleted the whole component
 * key) is simply not overridden.
 */
export function isFieldOverridden(
  viewer: RVViewer,
  nodePath: string,
  componentType: string,
  field: string,
): boolean {
  return sceneOverlayOverriddenFields(viewer, nodePath, componentType).includes(field)
    || referenceOverriddenFields(viewer, nodePath, componentType).includes(field);
}
