// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Patch authored ids only; preserve every non-JSON chunk byte for byte. */
export function patchGlbJson(bytes, mutate) {
  const fail = () => { throw new Error('Invalid GLB'); };
  if (bytes.byteLength < 20) fail();
  const view = new DataView(bytes);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2
    || view.getUint32(8, true) !== bytes.byteLength) fail();
  let offset = 12;
  let jsonEnd = 0;
  let binSeen = false;
  while (offset < bytes.byteLength) {
    if (offset + 8 > bytes.byteLength) fail();
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    if (length % 4 || offset + 8 + length > bytes.byteLength) fail();
    if (offset === 12) {
      if (type !== 0x4e4f534a) fail();
      jsonEnd = offset + 8 + length;
    } else {
      if (type === 0x4e4f534a) fail();
      if (type === 0x004e4942) {
        if (binSeen || offset !== jsonEnd) fail();
        binSeen = true;
      }
    }
    offset += 8 + length;
  }
  const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes, 20, jsonEnd - 20)));
  if (!doc || typeof doc !== 'object' || doc.asset?.version !== '2.0'
    || (doc.nodes !== undefined && !Array.isArray(doc.nodes))) fail();
  const result = mutate(doc);
  const json = new TextEncoder().encode(JSON.stringify(doc));
  const paddedLength = Math.ceil(json.length / 4) * 4;
  const output = new ArrayBuffer(20 + paddedLength + bytes.byteLength - jsonEnd);
  const out = new Uint8Array(output);
  out.set(new Uint8Array(bytes, 0, 12));
  const header = new DataView(output);
  header.setUint32(8, output.byteLength, true);
  header.setUint32(12, paddedLength, true);
  header.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + paddedLength);
  out.set(json, 20);
  out.set(new Uint8Array(bytes, jsonEnd), 20 + paddedLength);
  return { bytes: output, result };
}


/** Resolve authored NodeIds only, with the same optional # as hide inputs. */
export function nodesById(doc, id) {
  const normalized = id.startsWith('#') ? id.slice(1) : id;
  return (doc.nodes ?? []).filter(node => typeof node?.extras?.realvirtual?.NodeId === 'string'
    && node.extras.realvirtual.NodeId === normalized);
}

/** Patch authored ids only; preserve every non-JSON chunk byte for byte. */
export function applyHideToGlb(bytes, ids) {
  const patched = patchGlbJson(bytes, doc => {
    const requested = [...new Set(ids.map(id => id.startsWith('#') ? id.slice(1) : id))];
    const found = new Set();
    for (const id of requested) {
      for (const node of nodesById(doc, id)) {
        node.extras.realvirtual.Hidden = true;
        found.add(id);
      }
    }
    return { applied: requested.filter(id => found.has(id)), missing: requested.filter(id => !found.has(id)) };
  });
  return { bytes: patched.bytes, ...patched.result };
}
