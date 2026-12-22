// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { isReleased } from '../rv-release-gate';
import { isEncryptedEnvelope, KDF_LINK_KEY } from '../persistence/rv-crypto-format';
import { shareByteBudget } from './rv-share-budget';
import { getSharedGlbDecryptor, ShareDecryptError } from './rv-share-decrypt';
import {
  DEFAULT_SHARE_BYTE_BUDGET, ShareFetchError, SHARE_DECRYPT_MESSAGES, validateShareUrl,
  type FetchSharedGlbOptions, type SharedGlbPayload, type ShareGoneReason,
} from './rv-share-fetch';

/** Header carrying the `410` reason code; also accepted as a JSON body field. */
const GONE_REASON_HEADER = 'x-rv-share-reason';

function goneReasonOf(value: string | null | undefined): ShareGoneReason {
  const v = value?.trim().toLowerCase();
  if (v === 'expired' || v === 'deleted') return v;
  return undefined;
}

export async function downloadSharedGlb(
  url: string,
  options?: FetchSharedGlbOptions,
): Promise<SharedGlbPayload> {
  const target = validateShareUrl(url);
  const budget = Math.min(options?.byteBudget ?? Infinity, shareByteBudget());
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError('Invalid share byte budget');
  const doFetch = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);

  // Own controller so the budget can cut the stream even when the caller
  // passed no signal; the caller's signal is chained onto it.
  const controller = new AbortController();
  const external = options?.signal;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    controller.signal.throwIfAborted();
    return await transfer();
  } catch (e) {
    if (external?.aborted) throw new ShareFetchError('aborted', 'Loading was cancelled.', { cause: e });
    throw e;
  } finally {
    external?.removeEventListener('abort', onExternalAbort);
  }

  async function transfer(): Promise<SharedGlbPayload> {
    let resp: Response;
    try {
      resp = await doFetch(target.href, { signal: controller.signal, cache: 'no-store' });
    } catch (e) {
      if (external?.aborted) {
        throw new ShareFetchError('aborted', 'Loading was cancelled.', { cause: e });
      }
      // A rejected fetch with no response is the CORS shape: the browser refuses
      // to let us see whether the server answered at all. Same-origin failures
      // are genuine network errors, so the message differs by origin.
      const sameOrigin = typeof location !== 'undefined' && target.origin === location.origin;
      throw sameOrigin
        ? new ShareFetchError('network', `The shared file could not be loaded from ${target.host}.`, { cause: e })
        : new ShareFetchError(
            'cors',
            `${target.host} did not allow this page to read the file (CORS). `
            + 'The host must send an Access-Control-Allow-Origin header.',
            { cause: e },
          );
    }

    if (resp.status === 410) {
      let reason = goneReasonOf(resp.headers.get(GONE_REASON_HEADER));
      if (!reason) {
        // Second source: some gateways answer with a small JSON body instead of
        // a custom header. Never fatal — an unreadable body just means no reason.
        try {
          const body = await resp.clone().json() as { reason?: unknown };
          reason = goneReasonOf(typeof body?.reason === 'string' ? body.reason : null);
        } catch { /* no reason available */ }
      }
      throw new ShareFetchError('gone', goneMessage(reason), { status: 410, reason });
    }

    if (!resp.ok) {
      throw new ShareFetchError(
        'http',
        `${target.host} answered ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ''}.`,
        { status: resp.status },
      );
    }

    const meta = { finalUrl: resp.url || target.href, contentType: resp.headers.get('content-type') };
    const raw = resp.headers.get('content-length');
    const declared = Number(raw);
    if (declared > budget) {
      controller.abort();
      throw new ShareFetchError('too-large', tooLargeMessage(budget), { status: resp.status });
    }
    if (isReleased('share.largeEnvelope')) {
      const encoding = resp.headers.get('content-encoding');
      if (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(declared))) {
        controller.abort();
        throw new ShareFetchError('network', 'Invalid Content-Length for the shared file.');
      }
      const exact = raw !== null && (!encoding || encoding.toLowerCase() === 'identity');
      const fallback = Math.min(budget, DEFAULT_SHARE_BYTE_BUDGET);
      if (exact && resp.body) {
        return { ...meta, ...await readExact(resp.body, declared, fallback, controller.signal, options?.onProgress) };
      }
      if (!resp.body || declared > fallback) {
        controller.abort();
        throw new ShareFetchError('network', 'The model size could not be verified. Ask for a file with an exact Content-Length and identity encoding.');
      }
      return { ...meta, bytes: await readWithBudget(resp, fallback, controller, options?.onProgress) };
    }
    return { ...meta, bytes: await readWithBudget(resp, budget, controller, options?.onProgress) };
  }
}

async function readExact(body: ReadableStream<Uint8Array>, length: number, fallback: number, signal: AbortSignal,
  onProgress?: (received: number) => void): Promise<Pick<SharedGlbPayload, 'bytes' | 'streamedKdf'>> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let pending: Uint8Array = new Uint8Array(0);
  let received = 0;
  let encrypted = false;
  const mismatch = (): never => { throw new ShareFetchError('network', 'The file size does not match Content-Length.'); };
  async function next(): Promise<boolean> {
    signal.throwIfAborted();
    const result = await reader.read();
    signal.throwIfAborted();
    if (result.done) return false;
    pending = result.value;
    received += pending.byteLength;
    if (received > length) {
      if (encrypted) mismatch();
      if (received > fallback) throw new ShareFetchError('too-large', tooLargeMessage(fallback));
    }
    onProgress?.(received);
    return true;
  }
  async function readInto(out: Uint8Array) {
    signal.throwIfAborted();
    for (let at = 0; at < out.length;) {
      if (!pending.length && !await next()) mismatch();
      const n = Math.min(out.length - at, pending.length);
      out.set(pending.subarray(0, n), at);
      pending = pending.subarray(n);
      at += n;
    }
  }
  async function finish() {
    if (pending.length || received !== length) mismatch();
    while (await next()) { /* drain empty chunks and require EOF */ }
  }
  try {
    signal.throwIfAborted();
    if (length >= DEFAULT_SHARE_BYTE_BUDGET && typeof window !== 'undefined'
      && (await import('../../hooks/use-mobile-layout')).isMobileDevice()) {
      const { confirmLargeShare } = await import('./LargeShareDialog');
      if (!await confirmLargeShare(length, signal)) throw new ShareFetchError('aborted', 'Opening was cancelled.');
    }
    const prefix = new Uint8Array(Math.min(6, length));
    await readInto(prefix);
    encrypted = isEncryptedEnvelope(prefix);
    if (!encrypted) {
      const out = new Uint8Array(length);
      out.set(prefix);
      await readInto(out.subarray(prefix.length));
      // CORS can hide Content-Encoding, so decoded plaintext may exceed the wire length.
      const chunks: Uint8Array[] = [out];
      do {
        if (pending.length) chunks.push(pending);
      } while (await next());
      if (received === length) return { bytes: out.buffer };
      const bytes = joinChunks(chunks, received);
      if (length < 4 && isEncryptedEnvelope(bytes)) mismatch();
      return { bytes };
    }
    if (received > length) mismatch();
    const kdf = prefix[5];
    if (kdf !== 0 && !(kdf === KDF_LINK_KEY && isReleased('share.receiverChoice'))) {
      throw new ShareFetchError('decrypt-failed', SHARE_DECRYPT_MESSAGES['decrypt-failed']);
    }
    const decrypt = getSharedGlbDecryptor()?.stream;
    if (!decrypt) throw new ShareFetchError('encrypted-unsupported', SHARE_DECRYPT_MESSAGES['encrypted-unsupported']);
    try {
      const bytes = await decrypt({ prefix, length, signal, readInto, finish });
      return { bytes, streamedKdf: kdf };
    } catch (e) {
      throw toShareDecryptFetchError(e);
    }
  } catch (e) {
    cancel();
    if (e instanceof ShareFetchError) throw e;
    throw new ShareFetchError('network', 'The transfer failed before the file was complete.', { cause: e });
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

async function readWithBudget(
  resp: Response,
  budget: number,
  controller: AbortController,
  onProgress?: (received: number) => void,
): Promise<ArrayBuffer> {
  // No stream available (some mocks, some very old environments): fall back to
  // arrayBuffer() and check afterwards. Weaker — the bytes are already in
  // memory — but never weaker than not checking at all.
  if (!resp.body) {
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > budget) throw new ShareFetchError('too-large', tooLargeMessage(budget));
    onProgress?.(buf.byteLength);
    return buf;
  }

  controller.signal.throwIfAborted();
  const reader = resp.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  controller.signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let received = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      controller.signal.throwIfAborted();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > budget) {
        // Cut the transfer instead of draining it — the point of the budget is
        // to stop paying for the bytes, not to measure them after the fact.
        controller.abort();
        throw new ShareFetchError('too-large', tooLargeMessage(budget));
      }
      chunks.push(value);
      onProgress?.(received);
    }
  } catch (e) {
    if (e instanceof ShareFetchError) throw e;
    if (controller.signal.aborted) {
      throw new ShareFetchError('aborted', 'Loading was cancelled.', { cause: e });
    }
    throw new ShareFetchError('network', 'The transfer failed before the file was complete.', { cause: e });
  } finally {
    controller.signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }

  return joinChunks(chunks, received);
}

function joinChunks(chunks: Uint8Array[], received: number): ArrayBuffer {
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out.buffer;
}

function tooLargeMessage(budget: number): string {
  return `The shared file is larger than the ${Math.round(budget / (1024 * 1024))} MB limit and was not loaded.`;
}

function goneMessage(reason: ShareGoneReason): string {
  if (reason === 'expired') return 'This shared link has expired.';
  if (reason === 'deleted') return 'This shared link was deleted by its owner.';
  return 'This shared link is no longer available.';
}

/** Map a decryptor rejection onto the card's error kinds (plan-560 F6/F7). */
export function toShareDecryptFetchError(e: unknown): ShareFetchError {
  if (e instanceof ShareFetchError) return e;
  if (e instanceof ShareDecryptError) {
    if (e.code === 'link-incomplete') {
      return new ShareFetchError('link-incomplete', SHARE_DECRYPT_MESSAGES['link-incomplete'], { cause: e });
    }
    if (e.code === 'cancelled') {
      return new ShareFetchError('decrypt-cancelled', SHARE_DECRYPT_MESSAGES['decrypt-cancelled'], { cause: e });
    }
  }
  return new ShareFetchError('decrypt-failed', SHARE_DECRYPT_MESSAGES['decrypt-failed'], { cause: e });
}
