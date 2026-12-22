// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-ikpath-role-rule.ts — `IKPath.Role` is never written into placed content (plan-2585, gate R1
 * finding 2 / R2 finding 2). Such a write would be an override (plan-2580, node-identity 9), so ONE
 * candidate check in the shared field write path (`componentFieldRefusal`: scene commands
 * `component.setFields`, the asset editor's `editor.setField`, and through them `web_execute`)
 * refuses it, directly or nested, and inside an `AssetOverrides` patch. The Inspector shows the field
 * read-only there (`placedReadOnlyFields`, inspector-editors 8). In the document that owns the path
 * it stays an ordinary enum field (standard EnumEditor from the schema).
 */

import type { Object3D } from 'three';
import type { FieldWriteContext } from '../engine/rv-component-registry';
import type { NodeRegistry } from '../engine/rv-node-registry';
import { registerFieldCandidateCheck } from '../engine/rv-field-candidate-checks';
import { carriedRootKeysOf } from '../engine/rv-carried-root-keys';

export const IKPATH_ROLE_PLACED_REFUSAL = 'ikpath-role-placed-unsupported: Change Role in the document that owns the IKPath; placed content is never overridden.';

export const IKPATH_ROLE_VALUE_REFUSAL = 'Role must be Program or Sample.';

const isIkPath =(type: string): boolean => type.replace(/_\d+$/, '') === 'IKPath';

/** True when `node` lies in placed content (a placement of this document, at any depth). */
export function inPlacedContent(registry: NodeRegistry, node: Object3D): boolean {
  if (registry.docOccurrenceOf(node) || carriedRootKeysOf(node).some(isIkPath)) return true;
  // A reference node above it opens placed content (the planner's live placements, rv-placed-content.ts).
  for (let n = node.parent; n; n = n.parent) if (registry.isReferenceNode(n)) return true;
  return false;
}

/** The IKPath fields the Inspector shows read-only for `node` (Role in placed content). */
export function placedReadOnlyFields(registry: NodeRegistry | null | undefined, node: Object3D | null | undefined, type: string): string[] {
  return registry && node && isIkPath(type) && inPlacedContent(registry, node) ? ['Role'] : [];
}

function refuseRoleIntoPlacedContent(context?: Pick<FieldWriteContext, 'registry' | 'node'>): string | undefined {
  return context && inPlacedContent(context.registry, context.node) ? IKPATH_ROLE_PLACED_REFUSAL : undefined;
}

let installed = false;
/** Idempotent; registered by the scene field commands and the robot tools feature. */
export function registerIkPathRoleWriteRule(): void {
  if (installed) return;
  installed = true;
  registerFieldCandidateCheck('IKPath', (_data, changes, _address, context): Record<string, string> => {
    if (!Object.hasOwn(changes, 'Role')) return {};
    // Only the two canonical values (inspector-editors 2, 4).
    if (changes.Role !== 'Program' && changes.Role !== 'Sample') return { Role: IKPATH_ROLE_VALUE_REFUSAL };
    const reason = refuseRoleIntoPlacedContent(context);
    return reason ? { Role: reason } : {};
  }, { before: true });
  registerFieldCandidateCheck('AssetOverrides', (_data, changes): Record<string, string> => {
    const containsRole = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return false;
      const bag = (value as Record<string, unknown>).byAddress;
      if (!bag || typeof bag !== 'object') return false;
      return Object.values(bag).some(patch => patch && typeof patch === 'object'
        && Object.entries(patch).some(([type, data]) => data && typeof data === 'object'
          && (isIkPath(type) && Object.hasOwn(data, 'Role')
            || type.replace(/_\d+$/, '') === 'AssetOverrides' && containsRole(data))));
    };
    return containsRole(changes) ? { byAddress: IKPATH_ROLE_PLACED_REFUSAL } : {};
  }, { before: true });
}
