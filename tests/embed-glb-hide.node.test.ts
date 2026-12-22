// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { applyHideToGlb, hideModelKey } from '../src/embed/rv-embed-glb-hide';

function miniGlb(): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, nodes: [
    { name: 'Named', extras: { realvirtual: { NodeId: 'a', Other: 42 } } },
    { name: 'a', extras: { realvirtual: { NodeId: 'b' } } },
  ] }));
  const size = Math.ceil(json.length / 4) * 4;
  const bytes = new ArrayBuffer(20 + size + 12);
  const view = new DataView(bytes);
  [0x46546c67, 2, bytes.byteLength, size, 0x4e4f534a].forEach((n, i) => view.setUint32(i * 4, n, true));
  new Uint8Array(bytes).fill(32, 20, 20 + size);
  new Uint8Array(bytes).set(json, 20);
  view.setUint32(20 + size, 4, true); view.setUint32(24 + size, 0x004e4942, true);
  new Uint8Array(bytes).set([0, 17, 128, 255], 28 + size);
  return bytes;
}
function documentOf(bytes: ArrayBuffer) {
  return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, new DataView(bytes).getUint32(12, true))));
}
describe('GLB hide patch', () => {
  it('matches exact authored ids, preserves other fields, BIN and input bytes', () => {
    const input = miniGlb(), before = input.slice(0);
    const result = applyHideToGlb(input, ['#a', 'a', '#absent', 'Named', 'root/Named']);
    expect(result.applied).toEqual(['a']); expect(result.missing).toEqual(['absent', 'Named', 'root/Named']);
    expect(documentOf(result.bytes).nodes[0].extras.realvirtual).toEqual({ NodeId: 'a', Other: 42, Hidden: true });
    expect(documentOf(result.bytes).nodes[1].extras.realvirtual.Hidden).toBeUndefined();
    expect(new Uint8Array(input)).toEqual(new Uint8Array(before));
    expect(new Uint8Array(result.bytes).slice(-12)).toEqual(new Uint8Array(input).slice(-12));
    expect(new DataView(result.bytes).getUint32(8, true)).toBe(result.bytes.byteLength);
    expect(new DataView(result.bytes).getUint32(12, true) % 4).toBe(0);
    expect(result.bytes.byteLength).toBe(20 + new DataView(result.bytes).getUint32(12, true) + 12);
  });
  it('normalizes prefix/order and isolates variants', () => {
    expect(hideModelKey('x.glb', ['#b', 'a', 'a'])).toBe('x.glb#hide=a,b');
    expect(hideModelKey('x.glb', ['a'])).not.toBe(hideModelKey('x.glb', ['b']));
    expect(applyHideToGlb(miniGlb(), []).missing).toEqual([]);
  });
  it('rejects malformed containers and JSON', () => {
    expect(() => applyHideToGlb(new ArrayBuffer(0), [])).toThrow();
    for (const offset of [0, 4, 8, 12, 16]) {
      const bytes = miniGlb(); new DataView(bytes).setUint32(offset, 3, true);
      expect(() => applyHideToGlb(bytes, [])).toThrow();
    }
    const bytes = miniGlb(); new Uint8Array(bytes)[20] = 0;
    expect(() => applyHideToGlb(bytes, [])).toThrow();
  });
});
