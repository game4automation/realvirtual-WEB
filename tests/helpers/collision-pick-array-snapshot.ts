// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect } from 'vitest';
import type { BakeRegistry } from '../../src/core/engine/rv-bake-registry';
import { keepStructure } from '../../src/core/engine/rv-pick-backend';

function arrays(registry: BakeRegistry): ArrayBufferView[] {
  return [...registry.instances].flatMap(instance => {
    const chunkArrays = instance.chunks.flatMap(mesh => {
      const geometry = mesh.geometry, pick = instance.chunkOf.get(mesh)!.pick;
      return [geometry.getAttribute('position').array, ...(geometry.index ? [geometry.index.array] : []),
        ...Object.values(pick).filter((v): v is ArrayBufferView => ArrayBuffer.isView(v))];
    });
    const keepArrays = instance.keep.flatMap(mesh => {
      const geometry = mesh.geometry, position = geometry.getAttribute('position'), keep = keepStructure(mesh);
      return [...(position ? [position.array] : []), ...(geometry.index ? [geometry.index.array] : []),
        ...(keep ? [keep.position, keep.index] : []),
        ...Object.values(keep?.data ?? {}).filter((v): v is ArrayBufferView => ArrayBuffer.isView(v))];
    });
    return [...chunkArrays, ...keepArrays];
  });
}
export function snapshotCollisionArrays(registry: BakeRegistry) {
  return arrays(registry).map(view => ({ view, bytes: new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice() }));
}
/** Full byte comparison and original view identity, rather than a hash collision. */
export function expectCollisionArraysUnchanged(before: ReturnType<typeof snapshotCollisionArrays>, registry: BakeRegistry): void {
  const after = arrays(registry); expect(after.length).toBeGreaterThan(0); expect(after).toHaveLength(before.length);
  for (const [i, saved] of before.entries()) {
    expect(after[i], `array identity ${i}`).toBe(saved.view);
    expect(new Uint8Array(after[i].buffer, after[i].byteOffset, after[i].byteLength), `array bytes ${i}`).toEqual(saved.bytes);
  }
}
