// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getFieldDescriptor } from '../engine/rv-component-registry';
import { effectiveDataOf, fieldMetaOf } from '../engine/rv-field-meta';
import { evalCondition } from '../engine/rv-field-rules';
import { uiMetaLoaded, uiMetaOf } from '../engine/rv-ui-meta';
import { descriptorRejection, structListRejection } from './component-commands';
export { fieldRejection } from './component-commands';
import { fieldRendererRegistry } from './rv-field-renderer-registry';
import type { FieldReader } from '../engine/rv-field-rules';
import type { RVViewer } from '../rv-viewer';
import { isComponentReference } from '../engine/rv-node-path-rewrite.mjs';
import { storedReadOptions, hasCarriedRootComponent } from '../engine/rv-carried-root-keys';
import { exactInputNode } from '../engine/rv-reference-live-writer';

/** Visibility and rules share candidate -> inherited -> schema-default precedence. */
export function makeEffectiveReader(type: string, data: Readonly<Record<string, unknown>>, at?: unknown) {
  type = type.replace(/_\d+$/, '');
  const inherited = effectiveDataOf(type, { ...data }, at);
  const defaults = fieldRendererRegistry.defaultsFor(type, data);
  const read: FieldReader = (field: string): unknown => {
    if (Object.prototype.hasOwnProperty.call(data, field) && data[field] != null) return data[field];
    if (inherited[field] != null) return inherited[field];
    return defaults?.[field] ?? fieldMetaOf(type, field, data)?.default
      ?? getFieldDescriptor(type, field)?.default;
  };
  read.hasStored = field => {
    const source = Object.prototype.hasOwnProperty.call(data, field) ? data : inherited;
    const value = source[field];
    return value !== undefined && value !== null && value !== '';
  };
  const location = at as { nodePath?: string; viewer?: RVViewer | null } | undefined;
  const registry = location?.viewer?.registry;
  const owner = location?.nodePath ? registry?.getNode(location.nodePath) : null;
  if (registry && owner) read.referenceIdentity = field => {
    const value = read(field);
    if (!isComponentReference(value)) return undefined;
    // Picker paths are INPUT, before the ordinary field writer turns them into
    // addresses. Validate that candidate by the same exact-only writer resolver.
    if (value.path) {
      return exactInputNode(registry, value.path, location?.viewer?.currentModelRoot) ?? undefined;
    }
    if (!value.address) return undefined;
    const options = storedReadOptions(owner, type, field, value)
      ?? (hasCarriedRootComponent(owner, type) ? { scope: owner } : undefined);
    const result = registry.readStoredRef(options?.scope ? null : owner, value, options);
    return result.status === 'resolved' ? result.node : undefined;
  };
  return read;
}

export function visibleWhen(type: string, field: string, data: Record<string, unknown>, at?: unknown): boolean {
  if (!uiMetaLoaded()) return true;
  const condition = uiMetaOf(type, field)?.visibleWhen;
  return !condition || evalCondition(condition, makeEffectiveReader(type, data, at));
}

/** Only schema violations override presentation; read-only/ownership refusals do not. */
export function invalidStored(type: string, field: string, data: Record<string, unknown>): boolean {
  const descriptor = fieldMetaOf(type, field, data);
  if (!descriptor || !Object.prototype.hasOwnProperty.call(data, field)) return false;
  const value = data[field];
  return descriptorRejection(descriptor, value) !== null
    || (descriptor.type === 'json' && value !== null && structListRejection(type, field, value) !== null);
}

export function isVisible(type: string, field: string, data: Record<string, unknown>,
  context: { nodePath: string; viewer: import('../rv-viewer').RVViewer | null },
  gate?: (field: string) => boolean, bound = false, registryData = data, root: HTMLElement | null = null): boolean {
  return Array.from(root?.querySelectorAll<HTMLElement>('[data-field]') ?? [])
    .some(row => row.dataset.field === field && row.dataset.groupDraft === 'true')
    // Observational references retain their stored targets across a mode
    // change. Only active slot bindings need to bypass a hidden row here.
    || (bound && !getFieldDescriptor(type, field)?.refSignalTypes?.length)
    || invalidStored(type, field, data)
    || (visibleWhen(type, field, data, context) && fieldRendererRegistry.isFieldVisible(type, field, registryData, context)
      && (gate?.(field) ?? true));
}
