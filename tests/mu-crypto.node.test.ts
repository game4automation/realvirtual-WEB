// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// plan-2383 Phase 2 - 9.1b (crypto, fixed vectors, manipulation, acceptance rules).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  b64uDecode, b64uEncode, deriveSessionKey, getBackend, MuCryptoError, openMessage, sealMessage, SerialSealer,
} from '../src/core/multiuser/rv-mu-crypto';
import { MuAcceptor, type MuAcceptHead } from '../src/core/multiuser/rv-mu-accept';
import { relayVisibleHeader } from '../src/core/multiuser/rv-mu-codec';
import type { MuInner } from '../src/core/multiuser/rv-mu-protocol';

// Fixed vector inputs; VECTOR_* values were generated once and are frozen here.
export const K = Uint8Array.from({ length: 32 }, (_, i) => i);
export const JOIN = 'K7Q2XM';
const IV = Uint8Array.from({ length: 12 }, (_, i) => 0xa0 + i);
const HEAD = { type: 'signal_delta', cls: 'reliable', epoch: 'AAAAAAAAAAAAAAAAAAAAAA', epochNo: 3, seq: 17 } as const;
const INNER: MuInner = {
  v: 2, simTime: 12.5, type: 'signal_delta',
  signals: [{ name: 'Station1/Start', value: true }, { name: 'Msg', value: 'ok' }],
};
const VECTOR_SESSION_KEY = 'qMLjmfmlPJlNB-zEVbIP3-YIXNTyXaH8qX-5dScvqAw';
const VECTOR_CT = 'cjCe9ro-5HxZkP4zZOtQ3uuC0NqP4PeLNRzTV4NCsn87BYhdPjuUlknIwVdo621mKCqbNMV9pU4CcRn6BChj8RLKny_Y6JkSpQ3Eg-xTUlZ1-r8B_oTNik7Zwclj2Z-wUNmmNFqEpfNRF8e8WOXssmfFj4NbGnA7A2pOeiSiV3YZUWNDRCfp5W60jA';

describe('mu crypto vectors', () => {
  it('preserves the 64-character base64url alphabet', () => {
    const alphabet = Array.from({ length: 64 }, (_, i) => b64uEncode(Uint8Array.of(i << 2))[0]).join('');
    expect(alphabet).toHaveLength(64);
    expect(alphabet.startsWith('ABC')).toBe(true);
    expect(alphabet.endsWith('-_')).toBe(true);
  });

  it('cancels queued sealing on dispose while a healthy sealer still encrypts', async () => {
    const key = b64uDecode(VECTOR_SESSION_KEY), disposed = new SerialSealer(key, { backend: 'js' });
    const pending = disposed.seal(HEAD, INNER); disposed.dispose();
    await expect(pending).rejects.toThrow('disposed');
    await expect(disposed.seal(HEAD, INNER)).rejects.toThrow('disposed');
    const healthy = new SerialSealer(key, { backend: 'js' });
    try { expect(await openMessage(key, await healthy.seal(HEAD, INNER), { backend: 'js' })).toEqual(INNER); }
    finally { healthy.dispose(); }
  });
  it('derives the frozen session key identically on WebCrypto and JS', async () => {
    const wc = await deriveSessionKey(K, JOIN, { backend: 'webcrypto' });
    const js = await deriveSessionKey(K, JOIN, { backend: 'js' });
    expect(b64uEncode(wc)).toBe(VECTOR_SESSION_KEY);
    expect(b64uEncode(js)).toBe(VECTOR_SESSION_KEY);
  });

  it('seals to the frozen ciphertext on both backends and opens across backends', async () => {
    const key = b64uDecode(VECTOR_SESSION_KEY);
    const wc = await sealMessage(key, HEAD, INNER, { backend: 'webcrypto', iv: IV });
    const js = await sealMessage(key, HEAD, INNER, { backend: 'js', iv: IV });
    expect(wc.ct).toBe(VECTOR_CT);
    expect(js.ct).toBe(VECTOR_CT);
    expect(wc.iv).toBe(b64uEncode(IV));
    expect(await openMessage(key, wc, { backend: 'js' })).toEqual(INNER);
    expect(await openMessage(key, js, { backend: 'webcrypto' })).toEqual(INNER);
  });

  it('auto prefers WebCrypto; js forces the lazy noble fallback (plan-2620 replaces plan-789 "no JS fallback")', () => {
    expect(getBackend()).toBe('webcrypto');
    expect(getBackend({ backend: 'js' })).toBe('js');
  });

  it('without crypto.subtle (insecure LAN origin) the JS fallback opens and seals the same vectors', async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
    const realCrypto = globalThis.crypto;
    const key = b64uDecode(VECTOR_SESSION_KEY);
    const sealed = await sealMessage(key, HEAD, INNER, { backend: 'webcrypto', iv: IV });
    // Simulate an insecure LAN origin: getRandomValues exists, subtle does not.
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true, value: { getRandomValues: realCrypto.getRandomValues.bind(realCrypto) },
    });
    try {
      expect(getBackend()).toBe('js');
      expect(() => getBackend({ backend: 'webcrypto' })).toThrow(MuCryptoError);
      expect(b64uEncode(await deriveSessionKey(K, JOIN))).toBe(VECTOR_SESSION_KEY);
      expect((await sealMessage(key, HEAD, INNER, { iv: IV })).ct).toBe(VECTOR_CT);
      expect(await openMessage(key, sealed)).toEqual(INNER);
    } finally {
      Object.defineProperty(globalThis, 'crypto', real);
    }
  });

  it('relay-visible header has no address, signal name or value', async () => {
    const key = b64uDecode(VECTOR_SESSION_KEY);
    const env = await sealMessage(key, HEAD, INNER);
    expect(JSON.stringify(relayVisibleHeader(env))).not.toMatch(/Station1|Start|true|Msg/);
    expect(JSON.stringify(env)).not.toContain('Station1');
  });
});

describe('mu crypto negative cases', () => {
  const key = b64uDecode(VECTOR_SESSION_KEY);
  for (const backend of ['webcrypto', 'js'] as const) {
    it(`rejects tampering, wrong key and header changes (${backend})`, async () => {
      const env = await sealMessage(key, HEAD, INNER, { backend });
      const flip = env.ct.slice(0, 4) + (env.ct[4] === 'A' ? 'B' : 'A') + env.ct.slice(5);
      await expect(openMessage(key, { ...env, ct: flip }, { backend })).rejects.toMatchObject({ code: 'auth-failed' });
      await expect(openMessage(key, { ...env, seq: env.seq + 1 }, { backend })).rejects.toMatchObject({ code: 'auth-failed' });
      await expect(openMessage(key, { ...env, epochNo: 4 }, { backend })).rejects.toMatchObject({ code: 'auth-failed' });
      await expect(openMessage(key, { ...env, target: 'p2' }, { backend })).rejects.toMatchObject({ code: 'auth-failed' });
      await expect(openMessage(key, { ...env, stream: 'drive' }, { backend })).rejects.toMatchObject({ code: 'invalid-header' });
      const wrong = Uint8Array.from(key);
      wrong[0] ^= 1;
      await expect(openMessage(wrong, env, { backend })).rejects.toBeInstanceOf(MuCryptoError);
    });
  }

  it('outer type != inner type is rejected even with a valid tag', async () => {
    const env = await sealMessage(key, { ...HEAD, type: 'sim_state' }, INNER);
    await expect(openMessage(key, env)).rejects.toMatchObject({ code: 'type-mismatch' });
  });

  it('serial sealer keeps send order and survives a failing item', async () => {
    const s = new SerialSealer(key);
    const bad = s.seal(HEAD, { v: 2, simTime: NaN, type: 'sim_state' } as unknown as MuInner);
    const order: number[] = [];
    const ps = [1, 2, 3].map(n => s.seal({ ...HEAD, seq: n }, INNER).then(() => order.push(n)));
    await expect(bad).rejects.toBeDefined();
    await Promise.all(ps);
    expect(order).toEqual([1, 2, 3]);
  });
});

describe('mu acceptor (2.3 acceptance rules)', () => {
  const snap = (epoch: string, epochNo: number, seq: number, target?: string): MuAcceptHead =>
    ({ type: 'state_snapshot', epoch, epochNo, seq, ...(target ? { target } : {}) });
  const delta = (epoch: string, epochNo: number, seq: number): MuAcceptHead => ({ type: 'signal_delta', epoch, epochNo, seq });

  it('first message must be a snapshot; duplicates and backwards seq are dropped, gaps allowed', () => {
    const a = new MuAcceptor('me');
    expect(a.accept(delta('e1', 1, 1))).toMatchObject({ ok: false, reason: 'epoch-needs-snapshot' });
    expect(a.accept(snap('e1', 1, 5))).toEqual({ ok: true, startsEpoch: true });
    expect(a.lastSnapshotSeq).toBe(5);
    expect(a.accept(delta('e1', 1, 5))).toMatchObject({ ok: false, reason: 'duplicate-seq' });
    expect(a.accept(delta('e1', 1, 4))).toMatchObject({ ok: false, reason: 'duplicate-seq' });
    expect(a.accept(delta('e1', 1, 9))).toMatchObject({ ok: true, startsEpoch: false });
  });

  it('new epoch only via snapshot with higher epochNo; old epoch dropped', () => {
    const a = new MuAcceptor('me');
    a.accept(snap('e1', 1, 1));
    expect(a.accept(delta('e2', 2, 1))).toMatchObject({ ok: false, reason: 'epoch-needs-snapshot' });
    expect(a.accept(snap('e0', 0, 9))).toMatchObject({ ok: false, reason: 'old-epoch' });
    expect(a.accept(snap('e2', 2, 1))).toEqual({ ok: true, startsEpoch: true });
    expect(a.accept(delta('e1', 1, 50))).toMatchObject({ ok: false, reason: 'old-epoch' });
    expect(a.accept(snap('e3', 2, 1))).toMatchObject({ ok: false, reason: 'old-epoch' });
  });

  it('targeted snapshot: foreign target, unsolicited, then accepted once when expected', () => {
    const a = new MuAcceptor('me');
    expect(a.accept(snap('e1', 1, 1, 'other'))).toMatchObject({ ok: false, reason: 'foreign-target' });
    expect(a.accept(snap('e1', 1, 1, 'me'))).toMatchObject({ ok: false, reason: 'unsolicited-target' });
    a.expectSnapshot();
    expect(a.accept(snap('e1', 1, 2, 'me'))).toMatchObject({ ok: true });
    expect(a.accept(snap('e1', 1, 3, 'me'))).toMatchObject({ ok: false, reason: 'unsolicited-target' });
  });

  it('broadcast keyframes are accepted without an open request', () => {
    const a = new MuAcceptor('me');
    expect(a.accept(snap('e1', 1, 1)).ok).toBe(true);
    expect(a.accept(snap('e1', 1, 8)).ok).toBe(true);
    expect(a.lastSnapshotSeq).toBe(8);
  });
});

describe('mu crypto bundle hygiene', () => {
  it('@noble is never statically imported; only rv-mu-crypto loads it, by dynamic import (plan-2620)', () => {
    const dir = join(__dirname, '..', 'src', 'core', 'multiuser');
    for (const f of readdirSync(dir).filter(n => n.endsWith('.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/^\s*(import|export)\s[^;]*from\s+['"]@noble\//m);
      if (f !== 'rv-mu-crypto.ts') expect(src, f).not.toMatch(/@noble\//);
    }
    const crypto = readFileSync(join(dir, 'rv-mu-crypto.ts'), 'utf8');
    const nobleRefs = crypto.match(/['"]@noble\/[^'"]+['"]/g) ?? [];
    expect(nobleRefs.length).toBeGreaterThan(0);
    for (const ref of nobleRefs) expect(crypto).toContain(`import(${ref})`);
  });
});

describe('mu header validation (replay bypass fix)', () => {
  const key = b64uDecode(VECTOR_SESSION_KEY);
  const asAny = (v: unknown) => v as never;

  for (const backend of ['webcrypto', 'js'] as const) {
    it(`number -> string manipulation of seq/epochNo is rejected before decryption (${backend})`, async () => {
      const env = await sealMessage(key, HEAD, INNER, { backend });
      await expect(openMessage(key, asAny({ ...env, seq: String(env.seq) }), { backend })).rejects.toMatchObject({ code: 'invalid-header' });
      await expect(openMessage(key, asAny({ ...env, epochNo: String(env.epochNo) }), { backend })).rejects.toMatchObject({ code: 'invalid-header' });
    });
  }

  it('negative, fractional, non-finite and too-large counters are rejected', async () => {
    const env = await sealMessage(key, HEAD, INNER);
    for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 1e21, null, undefined, {}, [17]]) {
      await expect(openMessage(key, asAny({ ...env, seq: bad }))).rejects.toMatchObject({ code: 'invalid-header' });
      await expect(openMessage(key, asAny({ ...env, epochNo: bad }))).rejects.toMatchObject({ code: 'invalid-header' });
    }
    await expect(sealMessage(key, { ...HEAD, seq: -1 }, INNER)).rejects.toMatchObject({ code: 'invalid-header' });
    await expect(sealMessage(key, asAny({ ...HEAD, seq: '17' }), INNER)).rejects.toMatchObject({ code: 'invalid-header' });
  });

  it('other header fields: cls/stream must match type, epoch/iv/ct/target form', async () => {
    const env = await sealMessage(key, HEAD, INNER);
    const bad: Array<Record<string, unknown>> = [
      { cls: 'latest' }, { stream: 'drive' }, { type: 'signal_write' }, { type: 'cmd' }, { epoch: 'short' }, { epoch: 5 },
      { iv: 'AAAA' }, { iv: env.iv + '=' }, { ct: 'AAAA' }, { ct: 5 }, { target: '' }, { target: 'a\u0000b' },
    ];
    for (const b of bad) {
      await expect(openMessage(key, asAny({ ...env, ...b })), JSON.stringify(b)).rejects.toMatchObject({ code: 'invalid-header' });
    }
    const latest = { type: 'drive_sync', cls: 'latest', stream: 'drive', epoch: HEAD.epoch, epochNo: 1, seq: 1 } as const;
    await expect(sealMessage(key, { ...latest, stream: 'mu' }, INNER)).rejects.toMatchObject({ code: 'invalid-header' });
    await expect(sealMessage(key, { type: 'drive_sync', cls: 'latest', epoch: HEAD.epoch, epochNo: 1, seq: 1 }, INNER)).rejects.toMatchObject({ code: 'invalid-header' });
  });

  it('unknown extra fields are ignored and never enter the AAD (still opens)', async () => {
    const env = await sealMessage(key, HEAD, INNER);
    expect(await openMessage(key, asAny({ ...env, from: 'attacker', extra: 1 }))).toEqual(INNER);
  });

  it('the exact replay case: a string seq cannot resurrect an applied lower seq', async () => {
    const acceptor = new MuAcceptor('me');
    const head = (seq: unknown): MuAcceptHead => ({ type: 'signal_delta', epoch: HEAD.epoch, epochNo: 1, seq: seq as number });
    acceptor.accept({ type: 'state_snapshot', epoch: HEAD.epoch, epochNo: 1, seq: 1 });
    expect(acceptor.accept(head(9)).ok).toBe(true);
    expect(acceptor.accept(head(10)).ok).toBe(true);
    // Lexicographic "9" > 10 would have been accepted; now it is not even considered.
    expect(acceptor.accept(head('9'))).toMatchObject({ ok: false, reason: 'invalid-header' });
    expect(acceptor.accept(head(9))).toMatchObject({ ok: false, reason: 'duplicate-seq' });
    // And through the full receive path: a string-seq envelope never reaches the acceptor.
    const env = await sealMessage(key, { ...HEAD, seq: 9 }, INNER);
    await expect(openMessage(key, asAny({ ...env, seq: '9' }))).rejects.toMatchObject({ code: 'invalid-header' });
    // rejected heads leave the counters alone
    expect(acceptor.accept(head(11)).ok).toBe(true);
    for (const bad of [-1, 1.5, NaN, Infinity, '11', undefined]) {
      expect(acceptor.accept(head(bad))).toMatchObject({ ok: false, reason: 'invalid-header' });
    }
    expect(acceptor.accept(head(12)).ok).toBe(true);
  });

  it('inner message with a manipulated outer type stays rejected', async () => {
    const env = await sealMessage(key, { ...HEAD, type: 'sim_state' }, INNER); // header says sim_state, content signal_delta
    await expect(openMessage(key, env)).rejects.toMatchObject({ code: 'type-mismatch' });
    const good = await sealMessage(key, HEAD, INNER);
    await expect(openMessage(key, { ...good, type: 'sim_state' })).rejects.toMatchObject({ code: 'auth-failed' }); // valid form, but the AAD no longer matches
  });
});
