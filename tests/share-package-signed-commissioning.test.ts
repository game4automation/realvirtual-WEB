// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 post-impl B08 (SOL-R3 #4, section 9) — a SIGNED main document through the
 * whole package chain: real package build (`buildSharePackage`), the one share stamp
 * (`stampShareBundleMeta`, exactly what `runEncryptedShare` applies to a package) with
 * the receiver mode "commissioning", real encryption (`encryptShareGlb`), real
 * decryption in the receiver's `?glb=` boot and a real viewer.
 *
 * Checked against an INDEPENDENT copy of the original bytes taken before the build:
 * the main document inside the package is byte-identical, its rv_sig is still valid,
 * the receiver's loader verifies it as valid and the receiver lock really activates
 * the Commissioning workspace.
 */
import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import { RV_SIG_PLACEHOLDER, verifyRvSigDirect } from '../src/core/persistence/rv-sig-verify';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { buildSharePackage } from '../src/core/share/rv-share-package-author';
import { openShareBundle, stampShareBundleMeta } from '../src/core/share/rv-share-bundle';
import { encryptShareGlb } from '../src/core/share/rv-share-encrypt';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import { clearReceiverRestrictions } from '../src/core/share/rv-receiver-restrictions';
import { base64UrlToBytes, decryptGlb } from '../src/core/persistence/rv-crypto-utils';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { bootRealLoaderViewer, type Booted } from './helpers/nested-placement-fixture';
import { robotTree, ROBOT } from './helpers/share-bundle-fixture';

// The loader verifies against the test key (the production root key never signed this file).
const keys = vi.hoisted(() => ({ pub: '' }));
vi.mock('../src/core/persistence/rv-sig-verify', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/persistence/rv-sig-verify')>();
  return {
    ...real,
    verifyRvSigBuffer: (buffer: ArrayBuffer, refetch?: () => Promise<ArrayBuffer>, options?: object) =>
      real.verifyRvSigBuffer(buffer, refetch, { ...(options ?? {}), rootPublicKeyBase64: keys.pub }),
  };
});

const enc = new TextEncoder();
let privateKey: CryptoKey;
let booted: Booted | null = null;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  privateKey = pair.privateKey;
  keys.pub = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))));
});

afterEach(() => {
  booted?.h.dispose(); booted = null;
  vi.unstubAllGlobals();
  clearSharedGlb(); clearReceiverRestrictions(); resetProblemsForTests();
});

function glb(json: Record<string, unknown>): Uint8Array {
  const text = enc.encode(JSON.stringify(json));
  const jsonLength = (text.length + 3) & ~3;
  const out = new Uint8Array(20 + jsonLength);
  out.fill(0x20, 20);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, out.byteLength, true);
  view.setUint32(12, jsonLength, true); view.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20);
  return out;
}

/** A signed main document with one placement of the robot (rv_sig over the whole file). */
async function signedRoot(): Promise<ArrayBuffer> {
  const bytes = glb({
    asset: { version: '2.0' }, scene: 0,
    scenes: [{ nodes: [0], extras: { rv_sig: RV_SIG_PLACEHOLDER } }],
    nodes: [{ name: 'R1', extras: { realvirtual: { NodeId: 'nid-r1', AssetReference: { assetId: ROBOT }, PlacementMeta: {} } } }],
  });
  const marker = enc.encode(RV_SIG_PLACEHOLDER);
  let at = -1;
  outer: for (let i = 0; i <= bytes.length - marker.length; i++) {
    for (let j = 0; j < marker.length; j++) if (bytes[i + j] !== marker[j]) continue outer;
    at = i; break;
  }
  expect(at).toBeGreaterThan(0);
  const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, Uint8Array.from(bytes)));
  bytes.set(enc.encode(btoa(String.fromCharCode(...signature))), at);
  return bytes.buffer as ArrayBuffer;
}

describe('plan-2810 B08 — signed main document, commissioning stamp, encrypted round trip', () => {
  it('the receiver gets the original signed bytes, a valid signature and the Commissioning workspace', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.modeLock']);
    const root = await signedRoot();
    const original = new Uint8Array(root.slice(0)); // independent copy, taken before anything else touches the bytes
    expect((await verifyRvSigDirect(original.slice().buffer, { rootPublicKeyBase64: keys.pub })).state).toBe('valid');
    const robot = await objectToGlb(robotTree('Agilus'));

    // Author: the real package build; only the loader's resolver is a stub (one project document).
    const author = {
      documentOpenId: 1, currentModelRoot: null, currentModelScope: null, currentModelUrl: 'cell.glb',
      on: () => () => {},
      placements: {
        sourceOf: (ref: { catalogId?: string }) => (ref.catalogId === ROBOT
          ? { key: `resolved:project:prj:${ROBOT}`, resolve: async () => ({ url: `rvtest:${ROBOT}`, bytes: () => robot.slice(0) }) }
          : null),
      },
    } as unknown as RVViewer;
    const built = await buildSharePackage(author, root.slice(0), 'Cell');
    // The one stamp (receiver mode Commissioning), real encryption.
    const stamped = stampShareBundleMeta(built.bytes, { name: 'Cell', mode: 'commissioning' }, 'realvirtual WEB test');
    const { envelope, fragmentKey, password } = await encryptShareGlb(stamped);

    // Decrypted at the receiver: the main document is the original, byte for byte, and still validly signed.
    const plain = await decryptGlb(envelope.slice(0), password, base64UrlToBytes(fragmentKey));
    const opened = await openShareBundle(plain);
    expect(opened.manifest.shareMeta.mode).toBe('commissioning');
    const inside = opened.documentBytes.get(opened.manifest.root)!;
    expect(inside.byteLength).toBe(original.byteLength);
    expect(inside.every((b, i) => b === original[i])).toBe(true);
    expect((await verifyRvSigDirect(inside.slice().buffer, { rootPublicKeyBase64: keys.pub })).state).toBe('valid');

    // The real receiver boot: decrypt, check, load; the workspace lock comes from the package stamp.
    booted = await bootRealLoaderViewer();
    const v = booted.h.viewer;
    v.modes.register({ id: 'commissioning', label: 'Commissioning' });
    const signature: string[] = [];
    v.on('signature-state-changed', (e) => { signature.push(e.signatureState); });
    const restore = setSharedGlbDecryptor(bytes => decryptGlb(bytes, password, base64UrlToBytes(fragmentKey)));
    try {
      const result = await bootSharedGlb(v as unknown as ShareBootViewer, 'https://files.example.org/cell.rve.glb', {
        fetch: { fetchImpl: (async () => new Response(envelope.slice(0))) as typeof fetch },
      });
      expect(result).toEqual({ ok: true });
    } finally { restore(); }
    await v.whenSceneReady();
    expect(signature.at(-1)).toBe('valid');
    expect(v.modes.activeMode).toBe('commissioning');
  }, 300_000);
});
