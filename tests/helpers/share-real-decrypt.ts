// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 post-impl B07 — a key + password share opened with the REAL decryption:
 * the RVE1 envelope (PBKDF2 over password + `#k=` fragment) goes through
 * `bootSharedGlb`, the decryptor seam carries the real `decryptModelData` (the
 * cancellable password gate the Commercial adapter `share-decrypt.register.ts`
 * installs), and the test types the password into the gate. No plaintext is handed
 * to the boot: the only path from the envelope to the package is the decryption.
 */
import { fireEvent, waitFor } from '@testing-library/dom';
import { bootSharedGlb, type ShareBootResult, type ShareBootViewer } from '../../src/core/share/rv-share-boot';
import { setSharedGlbDecryptor } from '../../src/core/share/rv-share-decrypt';
import { decryptModelData, initFragmentSecret, resetFragmentSecretForTests } from '../../src/core/hmi/password-gate';
import { bytesToBase64Url, encryptGlb, FRAGMENT_BYTES, isEncryptedEnvelope, randomBytes } from '../../src/core/persistence/rv-crypto-utils';

export const SHARE_PASSWORD = 'pkg-share-pass-2026';

export interface RealDecryptBoot {
  result: ShareBootResult;
  /** Envelopes the real decryptor opened, with the size of the plaintext it produced. */
  decrypted: { envelopeBytes: number; plainBytes: number }[];
}

/** Encrypt `plain` with a fresh fragment, boot it from `url` and answer the real password gate. */
export async function bootRealEncryptedShare(viewer: ShareBootViewer, url: string, plain: ArrayBuffer, password = SHARE_PASSWORD): Promise<RealDecryptBoot> {
  const fragment = randomBytes(FRAGMENT_BYTES);
  const envelope = await encryptGlb(plain.slice(0), password, fragment, { iterations: 1000 });
  if (!isEncryptedEnvelope(new Uint8Array(envelope))) throw new Error('fixture: not an RVE1 envelope');
  resetFragmentSecretForTests();
  window.location.hash = `#k=${bytesToBase64Url(fragment)}`;
  initFragmentSecret();
  const decrypted: RealDecryptBoot['decrypted'] = [];
  const restore = setSharedGlbDecryptor(async (env) => {
    const out = await decryptModelData(env, { cancellable: true });
    decrypted.push({ envelopeBytes: env.byteLength, plainBytes: out.byteLength });
    return out;
  });
  try {
    const fetchImpl = (async () => new Response(envelope.slice(0), { status: 200, headers: { 'content-type': 'application/octet-stream' } })) as typeof fetch;
    const pending = bootSharedGlb(viewer, url, { fetch: { fetchImpl } });
    // The gate body loads on demand; allow the first module load on a cold server.
    const input = await waitFor(() => {
      const el = document.querySelector('#rv-password-gate-root input') as HTMLInputElement | null;
      if (!el) throw new Error('password gate not mounted');
      return el;
    }, { timeout: 15_000 });
    fireEvent.change(input, { target: { value: password } });
    const open = Array.from(document.querySelectorAll('#rv-password-gate-root button'))
      .find(b => /^open$/i.test(b.textContent ?? '')) as HTMLButtonElement | undefined;
    if (!open) throw new Error('password gate has no Open button');
    fireEvent.click(open);
    return { result: await pending, decrypted };
  } finally {
    restore();
    resetFragmentSecretForTests();
  }
}
