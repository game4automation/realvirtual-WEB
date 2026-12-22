// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** A real GLB JSON chunk; no renderer or additional resource fetch is needed. */
export function shareGlbBytes(overrides: Record<string, unknown> = {}, minBytes = 0): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [] }], nodes: [], ...overrides,
  }));
  const chunkLength = (Math.max(json.byteLength, minBytes - 20) + 3) & ~3;
  const buffer = new ArrayBuffer(20 + chunkLength);
  const view = new DataView(buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, buffer.byteLength, true);
  view.setUint32(12, chunkLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  const bytes = new Uint8Array(buffer);
  bytes.fill(0x20, 20);
  bytes.set(json, 20);
  return buffer;
}
