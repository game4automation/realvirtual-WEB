// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { stampGeneratorGlb } from '../src/core/share/rv-share-generator';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { defaultSceneExtras } from '../src/core/persistence/rv-glb-chunks';
import { parseShareMeta, type RvShareMeta } from '../src/core/share/rv-share-meta';
import { RECEIVER_MODES } from '../src/core/share/rv-receiver-lock';

describe('share generator stamp', () => {
  it.each(RECEIVER_MODES)('round-trips the receiver workspace %s', mode => {
    const stamped = stampGeneratorGlb(shareGlbBytes(), { v: 2, mode });
    expect(parseShareMeta(defaultSceneExtras(parseGlbChunks(stamped).json))?.mode).toBe(mode);
  });

  it.each(['editor', 'unknown', '', null, 42, {}, ['viewer']].map(mode => [mode] as const))('drops invalid reader and writer modes: %s', mode => {
    const meta = { v: 2, mode } as unknown as RvShareMeta;
    expect(parseShareMeta({ rv_share: meta })).not.toHaveProperty('mode');
    const stamped = stampGeneratorGlb(shareGlbBytes(), meta);
    expect(defaultSceneExtras(parseGlbChunks(stamped).json)!.rv_share).not.toHaveProperty('mode');
  });

  it('preserves JSON fields and the complete BIN chunk, with valid lengths and padding', () => {
    const jsonOnly = shareGlbBytes({ asset: { version: '2.0', generator: 'Unity', copyright: 'Owner' },
      buffers: [{ byteLength: 5 }], nodes: [{ name: 'Machine' }] });
    const bytes = new Uint8Array(jsonOnly.byteLength + 16);
    bytes.set(new Uint8Array(jsonOnly));
    const view = new DataView(bytes.buffer);
    view.setUint32(8, bytes.byteLength, true);
    view.setUint32(jsonOnly.byteLength, 8, true);
    view.setUint32(jsonOnly.byteLength + 4, 0x004e4942, true);
    bytes.set([1, 2, 3, 4, 5, 0, 0, 0], jsonOnly.byteLength + 8);
    const before = parseGlbChunks(bytes);
    const stamped = stampGeneratorGlb(bytes);
    const after = parseGlbChunks(stamped);
    expect(after.json).toEqual({ ...before.json,
      asset: { version: '2.0', copyright: 'Owner', generator: `realvirtual WEB ${__RV_VERSION__}` } });
    expect(after.restOffset % 4).toBe(0);
    expect(stamped.byteLength % 4).toBe(0);
    expect(after.bytes.subarray(after.restOffset)).toEqual(before.bytes.subarray(before.restOffset));
    expect(parseGlbChunks(bytes).json.asset).toEqual(before.json.asset); // input unchanged
    expect(new Uint8Array(stampGeneratorGlb(stamped))).toEqual(new Uint8Array(stamped));
  });

  it('handles a JSON-only GLB and a typed-array slice without reading surrounding bytes', () => {
    const input = new Uint8Array(shareGlbBytes());
    const carrier = new Uint8Array(input.length + 16);
    carrier.set(input, 8);
    const stamped = stampGeneratorGlb(carrier.subarray(8, 8 + input.length));
    expect(parseGlbChunks(stamped).json.asset).toEqual({ version: '2.0', generator: `realvirtual WEB ${__RV_VERSION__}` });
    expect(new Uint8Array(stampGeneratorGlb(stamped))).toEqual(new Uint8Array(stamped));
  });

  it('rejects malformed input', () => {
    expect(() => stampGeneratorGlb(new ArrayBuffer(8))).toThrow();
  });
});
