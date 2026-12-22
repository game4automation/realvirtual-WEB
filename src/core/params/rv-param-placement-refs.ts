// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { NodeRegistry } from '../engine/rv-node-registry';
import {
  applySchema, lateRefFields, getRegisteredFactories, resolveComponentRefs,
  getCapabilities,
  type ComponentSchema, type RVComponent,
} from '../engine/rv-component-registry';
import { forEachStoredReference } from '../engine/rv-reference-audit';

/** Re-resolution invalidates callbacks for the previous runtime configuration. */
export function cancelLateComponentRefs(instance: object, fields?: readonly string[]): void {
  const pending = lateRefFields.get(instance);
  if (fields) for (const field of fields) pending?.delete(field);
  else pending?.clear();
  if (!pending?.size) lateRefFields.delete(instance);
}

/**
 * A cold scene pass for declared replacement lifecycles. Authored reference values are the
 * source, never the resolved instance (which may already be disposed). The audit's
 * walk discovers reference-bearing fields; loader STEP 1/2 restores and resolves
 * schema ComponentReferences in the consumer's own file scope, including arrays.
 * Components own their derived caches/subscriptions through reapplyConfig, as on a
 * late pending-reference resolution. There are no component-type branches here.
 *
 * Undeclared holders are refused before teardown by rv-param-placement-check.
 * This pass must never pretend to refresh their private state.
 */
export function rebindPlacementConsumers(registry: NodeRegistry, roots: readonly Object3D[]): void {
  if (!roots.length) return;
  // Revisit reference consumers conservatively: after an OFF their target no longer
  // resolves, so selecting only currently resolved references would miss them.
  const seen = new Set<unknown>();
  registry.forEachNode((path, node) => {
    const extras = node.userData.realvirtual as Record<string, Record<string, unknown>> | undefined;
    if (!extras) return;
    const fields = new Map<string, Set<string>>();
    forEachStoredReference(extras, ref => {
      if (ref.source !== 'reference') return;
      const set = fields.get(ref.componentType) ?? new Set<string>();
      set.add(ref.field); fields.set(ref.componentType, set);
    });
    for (const [type, value] of registry.getComponentsAt(path)) {
      if (!value || seen.has(value) || !fields.has(type)) continue;
      seen.add(value);
      const instance = value as RVComponent;
      const schema = getRegisteredFactories().get(type)?.schema
        ?? (value.constructor as { schema?: ComponentSchema }).schema;
      if (!schema) continue;
      const refs = Object.fromEntries(Object.entries(schema).filter(([field, desc]) =>
        getCapabilities(type.replace(/_\d+$/, '')).placementRebindFields.includes(field)
        && fields.get(type)!.has(field) && (desc.type === 'componentRef' || desc.type === 'componentRefArray')));
      if (!Object.keys(refs).length) continue;
      const record = value as Record<string, unknown>;
      // Invalidate any scalar pending callback before its old target can arrive.
      cancelLateComponentRefs(record, Object.keys(refs));
      applySchema(record, refs, extras[type]);
      resolveComponentRefs(record, registry, registry.enclosingScope(node).root);
      // Resolve the complete reference set first, then refresh this consumer
      // once. A component may use its full init path to renew subscriptions.
      instance.reapplyConfig?.();
    }
  });
}
