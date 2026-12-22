// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { refreshSignalScope } from './rv-signal-scope-registrations';
import type { ReferenceResolutionContext } from './rv-reference-context';
import type { Object3D } from 'three';
import type { ComponentRef, NodeRegistry, ReferenceReadOptions, StoredReferenceLike } from './rv-node-registry';
import { recordResolvedReference } from './rv-resolved-reference-holders';

/** Fields of a component instance already waiting for a late target (no double queueing on re-resolution). */
const lateRefTokens = new WeakMap<object, Map<string, object>>();
const lateRefContexts = new WeakMap<object, Map<string, ReferenceResolutionContext | undefined>>();
export const lateRefFields = new WeakMap<object, Map<string, ComponentRef>>();

/**
 * plan-769 Phase 4b (F13, §2.3 rule 3) — a scalar ComponentReference whose target's
 * occurrence exists but is not materialised yet (`resolveRef` → `pending`): queued on
 * the registry (`whenResolved`); when the occurrence registers (`layout-content-added`)
 * the field is resolved again and the component's `reapplyConfig()` runs. Dropped
 * with the registry's reasons (missing / placement-missing / -cap / unloaded) — the
 * reference audit reports what stays unresolved.
 */
export function queueLateComponentRef(
  instance: Record<string, unknown>,
  key: string,
  ref: ComponentRef,
  registry: NodeRegistry,
  scope: Object3D | null | undefined,
  referrer: Object3D,
  options?: ReferenceReadOptions,
): void {
  if (typeof registry.whenResolved !== 'function' || typeof registry.resolveRef !== 'function') return;
  const context = options?.context;
  const storingNode = options?.scope ? null : referrer;
  const fields = lateRefFields.get(instance) ?? new Map<string, ComponentRef>();
  const contexts = lateRefContexts.get(instance) ?? new Map<string, ReferenceResolutionContext | undefined>();
  if (fields.get(key) === ref && contexts.get(key)?.occurrence === context?.occurrence) return;
  // A field reassigned while waiting must invalidate the old callback, even
  // when its new target is not pending (node-identity 4/8).
  fields.delete(key);
  contexts.delete(key);
  const status = registry.resolveRef(storingNode, ref as unknown as StoredReferenceLike, options);
  if (status.status !== 'pending') return;
  const tokens = lateRefTokens.get(instance) ?? new Map<string, object>();
  const token = {};
  tokens.set(key, token);
  lateRefTokens.set(instance, tokens);
  fields.set(key, ref);
  contexts.set(key, context);
  lateRefContexts.set(instance, contexts);
  lateRefFields.set(instance, fields);
  registry.whenResolved(storingNode, ref as unknown as StoredReferenceLike, () => {
    if (fields.get(key) !== ref || tokens.get(key) !== token) return;
    fields.delete(key);
    const res = registry.resolve(ref, options?.scope ?? scope, storingNode, context);
    const value = res.signalAddress ?? res.sensor ?? res.drive ?? res.node ?? res.component;
    if (value === undefined || value === null) return;
    instance[key] = value;
    refreshSignalScope(); // plan-2406 3C: a late PLC input joins the Signal-scope live control (no-op otherwise)
    recordResolvedReference(instance, registry, referrer, undefined, { [key]: value }, false, res.node === undefined);
    const reapply = (instance as { reapplyConfig?: (fieldName?: string) => void }).reapplyConfig;
    if (typeof reapply === 'function') {
      try { reapply.call(instance, key); } catch (e) { console.warn(`[components] reapplyConfig after a late reference failed (${key}):`, e); }
    }
  }, () => { if (fields.get(key) === ref && tokens.get(key) === token) fields.delete(key); }, options);
}

