// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';

/** The document occurrence that stores an override value (node-identity rule 9). */
export interface ReferenceResolutionContext { occurrence: string }

// Field provenance belongs to the occurrence, never to the JSON value or bake.
const contexts = new WeakMap<Object3D, Map<string, Map<string, ReferenceResolutionContext>>>();
const values = new WeakMap<Object3D, WeakMap<object, ReferenceResolutionContext>>();

export function fieldReferenceContext(node: Object3D, component: string, field: string): ReferenceResolutionContext | undefined {
  return contexts.get(node)?.get(component)?.get(field);
}

export function setFieldReferenceContext(node: Object3D, component: string, field: string, context?: ReferenceResolutionContext): void {
  let components = contexts.get(node);
  if (context && !components) { components = new Map(); contexts.set(node, components); }
  let fields = components?.get(component);
  if (context && !fields) { fields = new Map(); components!.set(component, fields); }
  if (context) fields!.set(field, context); else fields?.delete(field);
  rememberReferenceContext(node, node.userData?.realvirtual?.[component]?.[field], context);
}

/** Capture before an adapter copies a raw reference. No address/string matching. */
export function referenceContextOf(node: Object3D | null | undefined, value: unknown): ReferenceResolutionContext | undefined {
  return node && value && typeof value === 'object' ? values.get(node)?.get(value) : undefined;
}

/** Index JSON once on assignment/copy; readers do one WeakMap lookup. */
export function rememberReferenceContext(node: Object3D, value: unknown, context?: ReferenceResolutionContext): void {
  if (!value || typeof value !== 'object') return;
  let refs = values.get(node);
  if (context && !refs) { refs = new WeakMap(); values.set(node, refs); }
  if (!refs) return;
  const visit = (v: object): void => {
    if (context) refs!.set(v, context); else refs!.delete(v);
    for (const child of Object.values(v)) if (child && typeof child === 'object') visit(child);
  };
  visit(value);
}
