// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';

/** Load-time facts only. The placement admission walk stays in the lazy module.
 * Both the keys and the iterable index are weak: recording must not keep a
 * retired component, LogicStep, or document alive. */
export const resolvedReferenceHolders = new Set<WeakRef<object>>();
export const resolvedReferences = new WeakMap<object, {
  registry: NodeRegistry; node: Object3D; component: string | undefined;
  weak: WeakRef<object>;
  fields: Map<string, Map<unknown, boolean>>;
}>();

/** A schema assignment does not prove that an init-time cache was refreshed.
 * Retain earlier targets until disposal, or an explicit binding site replaces
 * the field after actually rebuilding its cache (including an empty cache). */
export function recordResolvedReference(holder: object, registry: NodeRegistry, node: Object3D,
  component: string | undefined, fields: Record<string, unknown>, refreshed = false, retainsContent = false): void {
  let refs = resolvedReferences.get(holder);
  if (!refs) {
    refs = { registry, node, component, fields: new Map(), weak: new WeakRef(holder) };
    resolvedReferences.set(holder, refs);
    resolvedReferenceHolders.add(refs.weak);
  }
  for (const [field, target] of Object.entries(fields)) {
    const targets = (!refreshed && refs.fields.get(field)) || new Map<unknown, boolean>();
    // A reference node survives a switch; its components and cached content do not.
    for (const value of Array.isArray(target) ? target : [target]) if (value != null) targets.set(value, targets.get(value) || retainsContent);
    refs.fields.set(field, targets);
  }
}

export function clearResolvedReferences(holder: object): void {
  const refs = resolvedReferences.get(holder);
  if (refs) resolvedReferenceHolders.delete(refs.weak);
  resolvedReferences.delete(holder);
}
