// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-glb-json-probe — a text probe of a GLB's JSON chunk.
 *
 * Answers "does this file mention X" without parsing it. Moved out of
 * `scene-store.ts` unchanged (plan-2624, file-size ratchet); it has no imports
 * and knows nothing about scenes.
 */

/** Memo of {@link glbJsonMentions}, per buffer and needle — base bytes are immutable once set. */
const _glbJsonMentionsMemo = new WeakMap<ArrayBuffer, Map<string, boolean>>();

/**
 * Does the JSON chunk of a GLB contain `needle` verbatim? A cheap text probe
 * (no JSON.parse), memoised per buffer: the document card asks on every render.
 */
export function glbJsonMentions(bytes: ArrayBuffer, needle: string): boolean {
  let memo = _glbJsonMentionsMemo.get(bytes);
  const hit = memo?.get(needle);
  if (hit !== undefined) return hit;
  let found = false;
  try {
    const view = new DataView(bytes);
    const isGlb = bytes.byteLength >= 20 && view.getUint32(0, true) === 0x46546c67;
    const json = isGlb
      ? new Uint8Array(bytes, 20, Math.min(view.getUint32(12, true), bytes.byteLength - 20))
      : new Uint8Array(bytes);
    found = new TextDecoder().decode(json).includes(needle);
  } catch {
    found = false;
  }
  if (!memo) { memo = new Map(); _glbJsonMentionsMemo.set(bytes, memo); }
  memo.set(needle, found);
  return found;
}