// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// plan-2383 Phase 2 - 9.1d (one k -> separate session and share keys, frozen vectors).
// The RVE1 fragment-mode roundtrip belongs to Phase 5 (rv-mu-model-share) and is not part of Phase 2.
import { describe, expect, it } from 'vitest';
import {
  b64uEncode, deriveSessionKey, deriveShareKey, generateSessionKey, newShareKeyId,
} from '../src/core/multiuser/rv-mu-crypto';

const K = Uint8Array.from({ length: 32 }, (_, i) => i);
const SHARE_KEY_ID = 'AAECAwQFBgcICQoLDA0ODw';
// Frozen vectors (independently reproduced with node:crypto hkdfSync when they were created).
const SESSION_VECTOR = 'qMLjmfmlPJlNB-zEVbIP3-YIXNTyXaH8qX-5dScvqAw';

describe('mu key derivation', () => {
  it('session and share keys are deterministic, 32 bytes and differ (separate labels)', async () => {
    const s1 = await deriveSessionKey(K, 'K7Q2XM');
    const s2 = await deriveSessionKey(K, 'K7Q2XM');
    const sh = await deriveShareKey(K, SHARE_KEY_ID);
    expect(s1).toHaveLength(32);
    expect(b64uEncode(s1)).toBe(b64uEncode(s2));
    expect(b64uEncode(s1)).toBe(SESSION_VECTOR);
    expect(b64uEncode(sh)).not.toBe(b64uEncode(s1));
    expect(b64uEncode(await deriveSessionKey(K, 'OTHER1'))).not.toBe(SESSION_VECTOR);
    expect(b64uEncode(await deriveShareKey(K, 'AAAAAAAAAAAAAAAAAAAAAA'))).not.toBe(b64uEncode(sh));
  });

  it('share key is identical on WebCrypto and the JS fallback', async () => {
    const wc = await deriveShareKey(K, SHARE_KEY_ID, { backend: 'webcrypto' });
    const js = await deriveShareKey(K, SHARE_KEY_ID, { backend: 'js' });
    expect(b64uEncode(wc)).toBe(b64uEncode(js));
  });

  it('a different k gives different keys; generated ids and keys have the right size', async () => {
    const k2 = generateSessionKey();
    expect(k2).toHaveLength(32);
    expect(b64uEncode(await deriveSessionKey(k2, 'K7Q2XM'))).not.toBe(SESSION_VECTOR);
    expect(newShareKeyId()).toHaveLength(22); // 16 bytes, unpadded base64url
    expect(newShareKeyId()).not.toBe(newShareKeyId());
  });
});
