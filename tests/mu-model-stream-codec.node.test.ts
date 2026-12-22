// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import vectors from './fixtures/mu-protocol-vectors.json';
import { decodeInner, encodeInner, MuCodecError } from '../src/core/multiuser/rv-mu-codec';
import { b64uDecode, b64uEncode, deriveModelKey, deriveSessionKey, MuCryptoError, openMessage,
  openModelMessage, sealMessage, sealModelMessage, validateEnvelope, type MuSealHead } from '../src/core/multiuser/rv-mu-crypto';
import { decodeModelBytes, encodeModelBytes } from '../src/core/multiuser/rv-mu-model-data';
import { MU_MODEL_LIMITS as L, MU_TYPE_CLASS, MU_TYPE_STREAM, type ModelChunk, type MuEnvelope, type PeerState } from '../src/core/multiuser/rv-mu-protocol';

const REV = 'a'.repeat(64), SECRET = Uint8Array.from({ length: 32 }, (_, i) => i);
const HEAD: MuSealHead = { type: 'model_chunk', cls: 'reliable', epoch: 'AAECAwQFBgcICQoLDA0ODw', epochNo: 0, seq: 1, target: 'guest-1' };
const CHUNK: ModelChunk = { v: 2, simTime: 0, type: 'model_chunk', rev: REV, index: 0, total: 1, byteLength: 3, bytes: 'AQID' };

describe('P4 strict codec and model-key crypto', () => {
  it('accepts chunks without a snapshot/address book and model-only or complete peer_state', () => {
    expect(decodeInner(encodeInner(CHUNK))).toEqual(CHUNK);
    expect(decodeModelBytes(CHUNK.bytes)).toEqual(new Uint8Array([1, 2, 3]));
    const peer: PeerState = { v: 2, type: 'peer_state', simTime: 0, selfId: 'guest-1', model: { rev: REV, have: -1 } };
    expect(decodeInner(encodeInner(peer))).toEqual(peer);
    const full: PeerState = { ...peer, pose: { pos: [0, 0, 0], dir: [0, 0, 1] }, selection: [] };
    expect(decodeInner(encodeInner(full))).toEqual(full);
    for (const patch of [{ model: { rev: REV, have: -2 } }, { model: { rev: REV, have: 1.5 } },
      { model: { rev: REV, have: 2040 } }, { model: { rev: 'x', have: -1 } }, { model: { rev: REV, have: -1, extra: 1 } },
      { model: undefined }, { pose: full.pose }, { selection: [] }, { extra: 'untrusted' }]) {
      expect(() => encodeInner({ ...peer, ...patch } as PeerState)).toThrow(MuCodecError);
    }
  });

  it('rejects unknown fields, inconsistent metadata, allocation sizes, indices and noncanonical bytes', () => {
    for (const patch of [{ rev: 'b'.repeat(63) }, { index: -1 }, { index: 0.1 }, { index: 1 }, { total: 0 }, { total: 2 },
      { byteLength: 0 }, { byteLength: L.maxPlainBytes + 1 }, { bytes: 'AQI=' }, { bytes: 'AQID=' }, { bytes: 'AQ_D' },
      { bytes: 'AQ ID' }, { extra: 1 }]) expect(() => encodeInner({ ...CHUNK, ...patch })).toThrow(MuCodecError);
    expect(() => encodeInner({ ...CHUNK, byteLength: 1, bytes: 'AR==' })).toThrow(MuCodecError); // nonzero unused bits
    expect(() => encodeInner({ ...CHUNK, byteLength: 2, bytes: 'AQL=' })).toThrow(MuCodecError);
    expect(() => validateEnvelope({ ...HEAD, target: undefined, iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA' })).toThrow(MuCryptoError);
    expect(() => validateEnvelope({ ...HEAD, iv: 'AAAAAAAAAAAAAAAA', ct: b64uEncode(new Uint8Array(L.maxCiphertextBytes + 1)) })).toThrow(MuCryptoError);
    expect(MU_TYPE_CLASS.model_chunk).toBe('reliable'); expect(MU_TYPE_STREAM.model_chunk).toBeUndefined();
  });

  it.each(['webcrypto', 'js'] as const)('reproduces independently frozen model and observer vectors (%s)', async backend => {
    const v = vectors.modelStreaming;
    const key = await deriveModelKey(SECRET, REV, { backend });
    expect(b64uEncode(key)).toBe(v.hkdf.modelKeyB64u);
    expect(v.hkdf.info).toBe(`rv-mu-v2/model/${REV}`);
    for (const vector of [v.chunkVector, v.peerStateVector]) {
      const inner = JSON.parse(vector.plaintext);
      const envelope = await sealModelMessage(key, REV, vector.head as MuSealHead, inner, { backend, iv: b64uDecode(vector.ivB64u) });
      expect(envelope.ct).toBe(vector.ctB64u);
      expect(await openModelMessage(key, REV, envelope, { backend })).toEqual(inner);
    }
    expect(await deriveModelKey(SECRET, 'b'.repeat(64), { backend })).not.toEqual(key);
    expect(await deriveSessionKey(SECRET, 'K7Q2XM', { backend })).not.toEqual(key);
  });

  it('authenticates type, seq, target and inner index; outer index/rev never supply metadata', async () => {
    const key = await deriveModelKey(SECRET, REV);
    const env = await sealModelMessage(key, REV, HEAD, CHUNK);
    for (const patch of [{ type: 'sim_state' }, { seq: 2 }, { target: 'guest-2' }]) {
      await expect(openModelMessage(key, REV, { ...env, ...patch } as MuEnvelope)).rejects.toThrow(MuCryptoError);
    }
    const ct = b64uDecode(env.ct);
    const encoded = encodeInner(CHUNK), position = new TextEncoder().encode(encoded.slice(0, encoded.indexOf('"index":0') + 8)).length;
    ct[position] ^= 1; // change the encrypted index byte, keeping header and ciphertext length intact
    await expect(openModelMessage(key, REV, { ...env, ct: b64uEncode(ct) })).rejects.toThrow(MuCryptoError);
    expect(await openModelMessage(key, REV, { ...env, index: 500, rev: 'evil' } as MuEnvelope)).toEqual(CHUNK);
    const badRole = { v: 2, type: 'peer_state', simTime: 0, selfId: 'guest-1', pose: { pos: [0, 0, 0], dir: [0, 0, 1] }, selection: [], model: { rev: REV, have: -1 } } as PeerState;
    const peerHead: MuSealHead = { ...HEAD, type: 'peer_state', cls: 'latest', stream: 'peer' };
    const bad = await sealMessage(key, peerHead, badRole);
    await expect(openModelMessage(key, REV, bad)).rejects.toThrow(MuCryptoError);
  });

  it('128 KiB raw bytes remain under 240 KiB for the complete outer JSON message', async () => {
    const key = await deriveModelKey(SECRET, REV);
    const inner: ModelChunk = { ...CHUNK, byteLength: L.chunkBytes, bytes: encodeModelBytes(new Uint8Array(L.chunkBytes)) };
    const env = await sealModelMessage(key, REV, { ...HEAD, target: 't'.repeat(64), seq: Number.MAX_SAFE_INTEGER }, inner);
    expect(new TextEncoder().encode(JSON.stringify({ ...env, from: 'h'.repeat(64), fromRole: 'host' })).length).toBeLessThanOrEqual(240 * 1024);
    expect(b64uDecode(env.ct).length).toBeLessThanOrEqual(L.maxCiphertextBytes);
    expect(await openMessage(key, env)).toEqual(inner);
    expect(vectors.modelStreaming.limits.rawChunkBytes).toBe(L.chunkBytes);
    expect(vectors.modelStreaming.limits.window).toBe(L.window);
    for (const c of vectors.modelStreaming.relayCases) {
      if (!('ct' in c.message)) continue;
      if (c.name.includes('without target')) expect(() => validateEnvelope(c.message)).toThrow();
      else expect(() => validateEnvelope(c.message)).not.toThrow();
    }
  });
});
