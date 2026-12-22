// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error — plain JS Node module, no type declarations by design.
import * as nodeCrypto from '../scripts/lib/rv-crypto.mjs';
import * as browserCrypto from '../src/core/persistence/rv-crypto-utils';
import {
  clearSessionKeys, decryptServedBytes, getSessionKey, setSessionKey,
} from '../src/core/persistence/rv-served-bytes';

const text = (s: string) => new TextEncoder().encode(s);
const decode = (b: ArrayBuffer | Uint8Array) => new TextDecoder().decode(b);
afterEach(clearSessionKeys);

for (const [name, impl] of [['Node', nodeCrypto], ['browser TS', browserCrypto]] as const) {
  describe(`${name} hosted link-key`, () => {
    it('round-trips empty, single-buffer and chunked payloads across both implementations', async () => {
      const fragment = browserCrypto.randomBytes(32);
      for (const size of [0, 1, 257]) {
        const plain = browserCrypto.randomBytes(size);
        const env = new Uint8Array(await impl.encryptGlbLinkKey(plain, fragment, { chunkSize: 64 }));
        const header = await impl.parseEnvelopeHeader(env);
        expect(header.kdf).toBe(1);
        expect(header.iterations).toBe(0);
        expect(new Uint8Array(await nodeCrypto.decryptGlbLinkKey(env, fragment))).toEqual(plain);
        expect(new Uint8Array(await browserCrypto.decryptGlbLinkKey(env, fragment))).toEqual(plain);
      }
      const env = await impl.encryptGlbLinkKey(text('single buffer'), fragment);
      expect((await impl.parseEnvelopeHeader(env)).chunkCount).toBe(1);
      expect(decode(await impl.decryptGlbLinkKey(env, fragment))).toBe('single buffer');
    });

    it('rejects a wrong valid fragment and invalid fragment lengths', async () => {
      const fragment = browserCrypto.randomBytes(32);
      const env = await impl.encryptGlbLinkKey(text('private document'), fragment);
      await expect(impl.decryptGlbLinkKey(env, browserCrypto.randomBytes(32))).rejects.toThrow();
      await expect(impl.deriveLinkKey(browserCrypto.randomBytes(31), browserCrypto.randomBytes(16)))
        .rejects.toThrow(/32 bytes/);
    });

    it('authenticates header fields, including per-file hkdfInfo', async () => {
      const fragment = browserCrypto.randomBytes(32);
      const env = new Uint8Array(await impl.encryptGlbLinkKey(text('private document'), fragment, {
        hkdfInfo: 'models/a.glb',
      }));
      for (const offset of [4, 11, 12 + env[10]]) {
        const changed = env.slice();
        changed[offset] ^= 1; // flags, salt, or first info byte (all remain parseable)
        await expect(impl.parseEnvelopeHeader(changed)).resolves.toBeDefined();
        await expect(impl.decryptGlbLinkKey(changed, fragment)).rejects.toThrow();
      }
      // Even rewriting KDF 1 into a structurally valid KDF 0 header fails GCM.
      const changed = env.slice();
      changed[5] = 0;
      new DataView(changed.buffer).setUint32(6, 1000, true);
      const key = await impl.deriveLinkKey(fragment, (await impl.parseEnvelopeHeader(env)).salt);
      await expect(impl.decryptEnvelope(changed, key)).rejects.toThrow();
    });

    it('rejects late chunk corruption even though the first chunk verifies', async () => {
      const fragment = browserCrypto.randomBytes(32);
      const env = new Uint8Array(await impl.encryptGlbLinkKey(browserCrypto.randomBytes(100), fragment, {
        chunkSize: 32,
      }));
      const header = await impl.parseEnvelopeHeader(env);
      const key = await impl.deriveLinkKey(fragment, header.salt);
      env[env.length - 1] ^= 1;
      expect(await browserCrypto.verifyKey(env, key)).toBe(true);
      await expect(impl.decryptGlbLinkKey(env, fragment)).rejects.toThrow();
    });

    it('rejects unknown KDF, KDF 1 with iterations, and KDF 0 without iterations', async () => {
      const env = new Uint8Array(await impl.encryptGlbLinkKey(text('test'), browserCrypto.randomBytes(32)));
      const unknown = env.slice();
      unknown[5] = 2;
      await expect(impl.parseEnvelopeHeader(unknown)).rejects.toThrow(/^unsupported kdf$/);
      const iterations = env.slice();
      new DataView(iterations.buffer).setUint32(6, 1, true);
      await expect(impl.parseEnvelopeHeader(iterations)).rejects.toThrow(/^malformed envelope$/);
      const legacy = env.slice();
      legacy[5] = 0;
      await expect(impl.parseEnvelopeHeader(legacy)).rejects.toThrow(/^malformed envelope$/);
      await expect(impl.encryptGlbLinkKey(text('test'), browserCrypto.randomBytes(32), { iterations: 1 }))
        .rejects.toThrow(/^malformed envelope$/);
    });
  });
}

describe('link-key publish probe and served bytes', () => {
  it('makeLinkKeyProbe requires the shared salt and uses PROBE_INFO', async () => {
    const fragment = browserCrypto.randomBytes(32);
    const salt = browserCrypto.randomBytes(16);
    await expect(nodeCrypto.makeLinkKeyProbe(fragment)).rejects.toThrow(/publish salt/);
    const probe = new Uint8Array(Buffer.from(await nodeCrypto.makeLinkKeyProbe(fragment, { salt }), 'base64'));
    const header = await browserCrypto.parseEnvelopeHeader(probe);
    expect(header.salt).toEqual(salt);
    expect(header.kdf).toBe(1);
    expect(header.iterations).toBe(0);
    expect(decode(header.hkdfInfo)).toBe(browserCrypto.PROBE_INFO);
    expect(decode(await browserCrypto.decryptGlbLinkKey(probe, fragment))).toBe(browserCrypto.PROBE_PLAINTEXT);
    await expect(browserCrypto.parseEnvelopeHeader(new Uint8Array())).rejects.toThrow(/malformed/);
    await expect(browserCrypto.decryptGlbLinkKey(probe.slice(0, -1), fragment)).rejects.toThrow();
    const damaged = probe.slice();
    damaged[damaged.length - 1] ^= 1;
    await expect(browserCrypto.decryptGlbLinkKey(damaged, fragment)).rejects.toThrow();
  });

  it('unlocks the probe once, then decrypts several files of that salt with different hkdfInfo', async () => {
    const fragment = browserCrypto.randomBytes(32);
    const salt = browserCrypto.randomBytes(16);
    const probe = new Uint8Array(Buffer.from(await nodeCrypto.makeLinkKeyProbe(fragment, { salt }), 'base64'));
    const header = await browserCrypto.parseEnvelopeHeader(probe);
    const key = await browserCrypto.deriveLinkKey(fragment, header.salt);
    expect(decode(await browserCrypto.decryptEnvelope(probe, key))).toBe(browserCrypto.PROBE_PLAINTEXT);
    expect(key.extractable).toBe(false);
    setSessionKey(header.salt, key);
    for (const [path, plain] of [
      ['models/a.glb', text('glTF document A')],
      ['cad/b.glb', text('glTF document B')],
      ['index.json', text('{"documents":[]}')],
      ['thumbnails/a.webp', browserCrypto.randomBytes(100)],
    ] as const) {
      const env = new Uint8Array(await nodeCrypto.encryptGlbLinkKey(plain, fragment, {
        salt, hkdfInfo: path, chunkSize: 16,
      }));
      expect(decode((await browserCrypto.parseEnvelopeHeader(env)).hkdfInfo)).toBe(path);
      expect(new Uint8Array(await decryptServedBytes(env, `p/${path}`))).toEqual(plain);
    }
    expect(getSessionKey(salt)).toBe(key);
    const foreign = await browserCrypto.encryptGlbLinkKey(text('other publish'), fragment);
    await expect(decryptServedBytes(foreign)).rejects.toMatchObject({ code: 'encrypted-without-key' });
  });
});
