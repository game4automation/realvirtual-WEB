// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { NativeByteInput } from './rv-native-byte-inventory';
import { nativeByteLinks } from './rv-native-byte-links';

/** Admission hint only. Unknown runtimes and macro code writes fail closed;
 * the lazy inventory and execution gate remain the authorities. */
export const nativeDefinition = (raw: unknown): boolean => {
  const runtime = (raw as { Runtime?: unknown } | null)?.Runtime;
  return runtime !== undefined && runtime !== 'Sandbox';
};
const carriers = 'userData realvirtual Macros steps args asset extras primitives nodes meshes scenes cameras animations materials images extensions KHR_lights_punctual lights'.split(' ');

export function hasNativeCode(value: unknown, seen = new Set<object>()): boolean {
  if (!value || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  if (nativeByteLinks.has?.(value)) return true;
  if (Array.isArray(value)) return value.some(v => hasNativeCode(v, seen));
  const v = value as Record<string, unknown>;
  if (nativeDefinition(v.ParametricComponent) || nativeDefinition(v.definition)
      || typeof (v.definition as { Code?: unknown } | null)?.Code === 'string'
      || Array.isArray(v.parametricChildren) && v.parametricChildren.length > 0) return true;
  if (typeof v.code === 'string' || (v.componentType === 'ParametricComponent'
      && (v.fieldName === 'Code' || v.fieldName === 'Runtime'))
      || v.type === 'ParametricComponent') return true;
  if (v.isObject3D) return hasNativeCode([v.userData, v.children, v.geometry, v.material], seen);
  // Only loader extras carriers, child bundles and macro arguments; never walk
  // arbitrary userData, geometry buffers or extension payloads.
  return carriers.some(key => hasNativeCode(v[key], seen));
}

/** No inventory, key formation or grants on the code-free path. */
export function hasNativeByteInput(input: NativeByteInput): boolean {
  return !!input.definitions?.some(nativeDefinition) || hasNativeCode([input.decoded, input.json, input.root, input.macros]);
}
