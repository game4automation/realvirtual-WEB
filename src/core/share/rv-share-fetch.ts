// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Fetching a shared GLB from a host we do not control (plan-386 §2.8).
 *
 * Three things make this different from `downloadGlb()`, which serves our own
 * deploy:
 *
 * 1. **The URL is attacker-controlled.** It arrives in a query parameter, so
 *    the scheme is validated before anything touches the network — `data:`,
 *    `blob:`, `file:` and `javascript:` are refused outright (F15/§9.1
 *    `fetch_RejectsNonHttpScheme`).
 * 2. **The size is unknown and unverifiable.** `Content-Length` is a *hint*: it
 *    is absent under chunked transfer, wrong behind a rewriting proxy, and can
 *    simply lie. The budget is therefore enforced on the streamed body, byte by
 *    byte, and a redirect changes nothing about it (F16/R9).
 * 3. **Failure needs a sentence, not a stack.** A missing CORS header currently
 *    surfaces as an opaque `TypeError` and an empty viewport. Every failure
 *    here is classified so the card can say what happened (F15).
 *
 * Only the share boot loads the body reader. Streamed ciphertext is never retained.
 */

/** Legacy ceiling, also used without a reliable Content-Length. */
export const DEFAULT_SHARE_BYTE_BUDGET = 250 * 1024 * 1024;

/** What went wrong, in terms a user-facing message can be built from. */
export type ShareFetchErrorKind =
  /** A shared model must not fetch additional files from unverified hosts. */
  | 'external-reference'
  /** Not an absolute http(s) URL. */
  | 'invalid-url'
  /** Network-level rejection with no response — in practice almost always CORS. */
  | 'cors'
  /** The link is gone: expired or deleted (HTTP 410). */
  | 'gone'
  /** The resolver answered 404: the share does not exist or was never published. */
  | 'not-found'
  /** Any other non-2xx response. */
  | 'http'
  /** Byte budget exceeded — the transfer was aborted mid-stream. */
  | 'too-large'
  /** Caller-supplied signal aborted the transfer. */
  | 'aborted'
  /** Anything else. */
  | 'network'
  /** An RVE1 envelope, but this edition has no decryptor installed (plan-560 F5). */
  | 'encrypted-unsupported'
  /** An RVE1 envelope, but the link carries no usable `#k=` secret (F6). */
  | 'link-incomplete'
  /** The visitor cancelled the password prompt (F7). */
  | 'decrypt-cancelled'
  /** The envelope is malformed, tampered with, or exceeds the key-derivation limit. */
  | 'decrypt-failed';

/** Card sentences of the encrypted-link kinds (plan-560 F5–F7), one place for boot and tests. */
export const SHARE_DECRYPT_MESSAGES = {
  'encrypted-unsupported': 'This model is encrypted and cannot be opened in this edition.',
  'link-incomplete': 'The link is incomplete (missing key).',
  'decrypt-cancelled': 'Opening was cancelled.',
  'decrypt-failed': 'The file is damaged or was tampered with.',
} as const;

/**
 * Why a `410` came back, when the server said (F10a).
 *
 * `undefined` means the server gave no reason — and then the viewer says
 * "no longer available" rather than inventing "expired". Claiming a cause we
 * were not told is exactly the kind of small lie that erodes trust in an
 * error message.
 */
export type ShareGoneReason = 'expired' | 'deleted' | 'blocked' | undefined;

export class ShareFetchError extends Error {
  readonly kind: ShareFetchErrorKind;
  readonly status?: number;
  readonly reason?: ShareGoneReason;

  constructor(kind: ShareFetchErrorKind, message: string, opts?: {
    status?: number;
    reason?: ShareGoneReason;
    cause?: unknown;
  }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ShareFetchError';
    this.kind = kind;
    if (opts?.status !== undefined) this.status = opts.status;
    if (opts?.reason !== undefined) this.reason = opts.reason;
  }
}

/**
 * Validate a shared-link target.
 *
 * Whitelist, not blacklist: only `http:` and `https:` pass. A blacklist would
 * have to enumerate every scheme a browser might grow.
 */
export function validateShareUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ShareFetchError('invalid-url', `Not a valid link: ${raw}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ShareFetchError(
      'invalid-url',
      `Only http(s) links can be shared — "${u.protocol}" is not allowed.`,
    );
  }
  return u;
}

export interface SharedGlbPayload {
  /** Present only after authenticated streaming. In that case bytes holds the transient plaintext. */
  streamedKdf?: number;
  bytes: ArrayBuffer;
  /** URL after redirects where the platform exposes it, else the request URL. */
  finalUrl: string;
  contentType: string | null;
}

export interface FetchSharedGlbOptions {
  /** Hard ceiling on transferred bytes. Capped at the released share budget. */
  byteBudget?: number;
  /** Caller cancellation (page navigation, user cancel). */
  signal?: AbortSignal;
  /** Progress in bytes received so far; total is deliberately not promised. */
  onProgress?: (received: number) => void;
  /** Injectable for tests. Defaults to `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
}

export async function fetchSharedGlb(url: string, options?: FetchSharedGlbOptions): Promise<SharedGlbPayload> {
  return (await import('./rv-share-download')).downloadSharedGlb(url, options);
}

/** User-facing sentence for any failure of this module. */
export function describeShareFetchError(e: unknown): string {
  if (e instanceof ShareFetchError) return e.message;
  return e instanceof Error ? e.message : String(e);
}
