// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 9.12: tests/fixtures/mu-protocol-vectors.json is the shared source for plan-2619.
// It was generated independently of src/; the implementation must reproduce it byte for byte.
import { describe, expect, it } from 'vitest';
import vectors from './fixtures/mu-protocol-vectors.json';
import { b64uDecode, b64uEncode, deriveShareKey, sha256 } from '../src/core/multiuser/rv-mu-crypto';
import { encryptRvmuBlob, parseRvmuHeader, RVMU_HEADER_BYTES, toHex } from '../src/core/multiuser/rv-mu-blob';
import { announcesHeartbeat, MU_HEARTBEAT_INTERVAL_MS, MU_HEARTBEAT_MESSAGE } from '../src/core/multiuser/rv-mu-ws-transport';
import { MuCryptoError, openMessage, sealMessage, validateEnvelope, type MuSealHead } from '../src/core/multiuser/rv-mu-crypto';
import { MU_PRESENCE_LIMITS, MU_TYPE_CLASS, MU_TYPE_STREAM, type MuEnvelope, type MuInner, type MuType } from '../src/core/multiuser/rv-mu-protocol';
import {
  PEER_STATE_MIN_INTERVAL_MS, PRESENCE_POSE_INTERVAL_MS, PRESENCE_SELECTION_INTERVAL_MS,
} from '../src/core/multiuser/rv-mu-presence';

const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map(b => parseInt(b, 16)));
// The inline vector of tests/mu-crypto.node.test.ts (plan-2383), the older copy of the same key.
const INLINE_SESSION_KEY = 'qMLjmfmlPJlNB-zEVbIP3-YIXNTyXaH8qX-5dScvqAw';

describe('mu protocol vectors (plan-2620 9.12)', () => {
  it('the fixture session key equals the inline plan-2383 vector', () => {
    expect(vectors.hkdf.sessionKeyB64u).toBe(INLINE_SESSION_KEY);
  });

  it('the RVMU encoder reproduces the frozen container', async () => {
    const v = vectors.rvmuBlob;
    const key = await deriveShareKey(hex(vectors.hkdf.ikmHex), v.shareKeyId);
    expect(b64uEncode(key)).toBe(vectors.hkdf.shareKeyB64u);
    const plain = Uint8Array.from({ length: v.plainSize }, (_, i) => (i * 31 + 7) & 0xff);
    const { container, revision } = await encryptRvmuBlob(plain, b64uDecode(vectors.hkdf.shareKeyB64u), v.shareId, { chunkSize: v.chunkSize });
    expect(toHex(revision)).toBe(v.revisionHex);
    expect(toHex(container.subarray(0, RVMU_HEADER_BYTES))).toBe(v.headerHex);
    expect(container.length).toBe(v.containerLength);
    expect(toHex(container.subarray(container.length - 16))).toBe(v.lastTagHex);
    expect(toHex(await sha256(container))).toBe(v.containerSha256Hex);
    expect(parseRvmuHeader(hex(v.headerHex), v.containerLength).count).toBe(2);
  });

  it('heartbeat frame, interval and announcement parsing match the fixture', () => {
    expect(MU_HEARTBEAT_MESSAGE).toBe(vectors.heartbeat.client);
    expect(MU_HEARTBEAT_INTERVAL_MS).toBe(vectors.heartbeat.intervalMs);
    for (const a of vectors.heartbeat.announcements) expect(announcesHeartbeat(a.message)).toBe(a.heartbeat);
  });

  // plan-2620 P3: presence vectors, shared with CONNECT xUnit and mu-relay.
  it('presence: the client reproduces the frozen peer_state envelope; every tampered head field fails', async () => {
    const v = vectors.presence.peerStateVector;
    const key = b64uDecode(v.keyB64u);
    const inner = JSON.parse(v.plaintext) as MuInner;
    const env = await sealMessage(key, v.head as MuSealHead, inner, { iv: b64uDecode(v.ivB64u) });
    expect(env.ct).toBe(v.ctB64u);
    expect(await openMessage(key, env)).toEqual(inner);
    for (const t of v.tampered) {
      await expect(openMessage(key, { ...env, [t.field]: t.value } as MuEnvelope)).rejects.toThrow(MuCryptoError);
    }
  });

  it('presence: type table, limits and relay-case heads agree with the client', () => {
    const p = vectors.presence;
    for (const [type, spec] of Object.entries(p.types) as Array<[MuType, { cls: string; stream?: string }]>) {
      expect(MU_TYPE_CLASS[type]).toBe(spec.cls);
      expect(MU_TYPE_STREAM[type]).toBe(spec.stream);
    }
    expect(p.limits.maxCiphertextBytes).toBe(MU_PRESENCE_LIMITS.maxCiphertextBytes);
    expect(p.limits.maxPeerPlaintextBytes).toBe(MU_PRESENCE_LIMITS.maxPeerPlaintextBytes);
    expect(p.limits.maxParticipants).toBe(MU_PRESENCE_LIMITS.maxParticipants);
    expect(p.limits.maxSelection).toBe(MU_PRESENCE_LIMITS.maxSelection);
    expect(p.limits.maxAddressLength).toBe(MU_PRESENCE_LIMITS.maxAddressLength);
    expect(p.limits.maxNameLength).toBe(MU_PRESENCE_LIMITS.maxNameLength);
    expect(p.limits.peerStateMinIntervalMs).toBe(PEER_STATE_MIN_INTERVAL_MS);
    expect(Math.ceil(1000 / p.limits.peerStateMinIntervalMs)).toBeLessThanOrEqual(p.limits.peerStatePerSecond);
    expect(1000 / PRESENCE_POSE_INTERVAL_MS).toBeLessThanOrEqual(p.limits.presencePoseHz);
    expect(p.limits.selectionMinIntervalMs).toBe(PRESENCE_SELECTION_INTERVAL_MS);
    // Header shape: what the relay accepts, the client validator accepts, and vice versa.
    for (const c of p.relayCases) {
      if (!('ct' in c.message)) continue;
      const expectation = c.expect as { error?: string };
      if (expectation.error === 'invalid_envelope') expect(() => validateEnvelope(c.message), c.name).toThrow(MuCryptoError);
      else expect(() => validateEnvelope(c.message), c.name).not.toThrow();
    }
  });
});
