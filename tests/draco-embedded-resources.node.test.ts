// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Document, NodeIO } from '@gltf-transform/core';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compressGlbBytes, getIO } from '../scripts/compress-glb.mjs';
import { readGlb, writeGlb } from '../scripts/lib/rv-glb.mjs';
import { sha256Buffer } from '../scripts/lib/rv-hash.mjs';
import { compressStagedGlbs, hasEmbeddedBufferViewResources } from '../scripts/lib/rv-publish-draco.mjs';

vi.mock('../scripts/compress-glb.mjs', async importOriginal => {
  const original = await importOriginal<typeof import('../scripts/compress-glb.mjs')>();
  return {
    ...original,
    compressGlbBytes: vi.fn(original.compressGlbBytes),
    getIO: vi.fn(original.getIO),
  };
});

const THRESHOLD = 1024;

beforeEach(() => {
  vi.mocked(compressGlbBytes).mockClear();
  vi.mocked(getIO).mockClear();
});

describe('embedded bufferView resources (plan-2469, 9.10)', () => {
  it('finds numeric references recursively within any extras, including bufferView zero', () => {
    expect(hasEmbeddedBufferViewResources({ nodes: [{ extras: { realvirtual: { FmuEmbed: { bufferView: 0 } } } }] })).toBe(true);
    expect(hasEmbeddedBufferViewResources({ scenes: [{ extras: { future: [{ nested: { bufferView: 2 } }] } }] })).toBe(true);
    expect(hasEmbeddedBufferViewResources({ meshes: [{ primitives: [{ extras: { resource: { bufferView: 3 } } }] }] })).toBe(true);
    expect(hasEmbeddedBufferViewResources({ images: [{ bufferView: 0 }], nodes: [{ extras: { note: 'bufferView', bufferView: '0' } }] })).toBe(false);
    expect(hasEmbeddedBufferViewResources(null)).toBe(false);
  });

  it('keeps an above-threshold synthetic FmuEmbed GLB raw, with the payload hash intact', async () => {
    const document = new Document();
    const buffer = document.createBuffer();
    const position = document.createAccessor().setType('VEC3').setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])).setBuffer(buffer);
    const indices = document.createAccessor().setType('SCALAR').setArray(new Uint16Array([0, 1, 2])).setBuffer(buffer);
    const mesh = document.createMesh('Synthetic machine').addPrimitive(document.createPrimitive().setAttribute('POSITION', position).setIndices(indices));
    const node = document.createNode('FMU resource').setMesh(mesh);
    document.createScene('Synthetic scene').addChild(node);
    const source = await new NodeIO().writeBinary(document);
    const { json, rest } = readGlb(source);
    const payload = Buffer.alloc(2 * THRESHOLD, 0x42);
    payload.set([0x50, 0x4b, 3, 4]); // Synthetic opaque ZIP-like bytes, no customer FMU.
    const payloadHash = sha256Buffer(payload);
    const viewIndex = json.bufferViews.length;
    const payloadOffset = rest.length - 8;
    json.bufferViews.push({ buffer: 0, byteOffset: payloadOffset, byteLength: payload.length });
    json.buffers[0].byteLength = payloadOffset + payload.length;
    json.nodes[0].extras = { realvirtual: { FmuEmbed: { bufferView: viewIndex, sha256: payloadHash } } };
    const bin = Buffer.concat([rest, payload]);
    bin.writeUInt32LE(bin.length - 8, 0);
    const raw = writeGlb(json, bin);
    expect(raw.length).toBeGreaterThan(THRESHOLD);
    expect(raw.length).toBeLessThan(8 * 1024);
    expect(hasEmbeddedBufferViewResources(readGlb(raw).json)).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'rv-draco-embedded-'));
    try {
      writeFileSync(join(dir, 'project.json'), JSON.stringify({ documents: [{ id: 'doc_fmu', path: 'fmu.glb' }] }));
      writeFileSync(join(dir, 'fmu.glb'), raw);
      const [report] = await compressStagedGlbs(dir, { channel: 'demo', cli: true, thresholdBytes: THRESHOLD });
      expect(report).toMatchObject({ decision: 'raw', source: 'cli', reason: 'embedded-resources',
        sha256: sha256Buffer(raw), dracoBytes: null, cacheHit: false });
      expect(report.tolerance).toBeUndefined();
      expect(compressGlbBytes).not.toHaveBeenCalled();
      expect(getIO).not.toHaveBeenCalled();
      const output = readFileSync(join(dir, 'fmu.glb'));
      expect(output).toEqual(raw);
      const result = readGlb(output);
      const reference = result.json.nodes[0].extras.realvirtual.FmuEmbed;
      const view = result.json.bufferViews[reference.bufferView];
      expect(sha256Buffer(result.rest.subarray(8 + view.byteOffset, 8 + view.byteOffset + view.byteLength))).toBe(payloadHash);
      expect(reference.sha256).toBe(payloadHash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
