// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Lazy byte checks shared by the main document and cached placements. */
import { cacheKeyFor } from '../library/rv-asset-hash-registry';
import { digestOfBytes } from '../share/rv-share-trust-store';
import type { ByteOrigin, CodeEvidence, CodeOpening } from './rv-script-trust';
import { viewerBuildDirectory } from './rv-page-origin-kind';
import { byteOriginOf, carryByteOrigin, classifyByteOrigin, restoreCodeOrigin, parserByteOrigin, readTrackedBody } from './rv-script-trust';

const ORIGIN_HEADER = 'x-rv-byte-origin-v1';

type IndexKind = 'documents' | 'projects';
type Fingerprint = { url: string; digest: string };
declare const __RV_BUNDLED_INDEXES__: Record<IndexKind, string>;
const indexes = new Map<string, Promise<Map<string, string>>>();

// Vite dev serves this module from <base>/src/core/engine/. This fallback
// identifies static files only. It never expands the CONNECT allowlist.
function staticRoot(): URL | null {
  const built = viewerBuildDirectory();
  if (built || !import.meta.env.DEV) return built;
  const module = new URL(import.meta.url);
  return /^https?:$/.test(module.protocol) && module.pathname.endsWith('/src/core/engine/rv-asset-cache-origin.ts')
    ? new URL('../../../', module) : null;
}

async function loadIndex(root: URL, kind: IndexKind, pin: string) {
  const url = new URL('assets/rv-' + kind + '-' + pin + '.json', root);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!response.ok || response.redirected) throw new Error('Missing build index');
  const bytes = await response.arrayBuffer();
  if (pin !== 'dev' && await digestOfBytes(bytes) !== pin) throw new Error('Build index changed');
  const rows: { path: string; sha256: string }[] = JSON.parse(new TextDecoder().decode(bytes));
  return new Map(rows.map(({ path, sha256 }) => [path, sha256] as const));
}

async function listed(root: URL, kind: IndexKind, proof: Fingerprint): Promise<boolean> {
  const url = new URL(proof.url);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)
    || /^\/+project-folders(?:\/|$)/i.test(decodeURIComponent(url.pathname))
    || /%(?:25|2f|5c)/i.test(url.pathname)) return false;
  const path = decodeURIComponent(url.pathname.slice(root.pathname.length));
  if (!/^(?:demo-realvirtual|library)\//.test(path) || /;|\/\.\./.test(path)) return false;
  const pin = typeof __RV_BUNDLED_INDEXES__ !== 'undefined' ? __RV_BUNDLED_INDEXES__[kind]
    : import.meta.env.DEV ? 'dev' : null;
  if (!pin) return false;
  const key = root.href + kind + pin;
  let index = indexes.get(key);
  if (!index) {
    index = loadIndex(root, kind, pin);
    indexes.set(key, index);
    void index.catch(() => indexes.delete(key));
  }
  return (await index).get(path) === proof.digest;
}

/** A shipped project manifest can accompany its own document. Other
 * openings still have to qualify through the ordinary origin policy. */
async function bundledEvidence(body: CodeEvidence, manifest: ByteOrigin | undefined,
  project: CodeEvidence | undefined): Promise<CodeEvidence['bundled']> {
  try {
    const root = staticRoot();
    if (!root || root.origin !== location.origin || !await listed(root, 'documents', body)) return;
    if (project && body.url.startsWith(new URL('.', project.url).href)
      && await listed(root, 'projects', project)) return { manifest };
    return {};
  } catch { return undefined; }
}

/** True for a url on the page's own origin (or a relative one). */
export function isSameOrigin(url: string): boolean {
  if (typeof location === 'undefined') return true;
  try { return new URL(url, location.href).origin === location.origin; }
  catch { return false; }
}

/** Cache-owned header, always overwritten on network stores, never accepted from a host. */
export function restoreCachedOrigin(blob: Blob, response: Response, requestedUrl: string): void {
  try {
    const meta = JSON.parse(response.headers.get(ORIGIN_HEADER) ?? 'null');
    if (meta && (typeof meta.sourceUrl === 'string' || meta.sourceUrl === null)
      && (meta.originClass === 'same-origin-http' || meta.originClass === 'foreign-or-unknown')) {
      const origin = classifyByteOrigin(meta.sourceUrl);
      // A same-origin token belongs to this exact request, never another URL
      // named by a cached (or historically host-supplied) header.
      if (origin.originClass === 'same-origin-http'
        && (meta.originClass !== 'same-origin-http'
          || cacheKeyFor(meta.sourceUrl) !== cacheKeyFor(requestedUrl))) return;
      // Any recorded origin must belong to this exact request, regardless of
      // the current source settings or which runtime will consume the bytes.
      if (typeof meta.sourceOrigin === 'string'
        && (meta.sourceOrigin !== origin.sourceOrigin || typeof meta.sourceUrl !== 'string'
          || cacheKeyFor(meta.sourceUrl) !== cacheKeyFor(requestedUrl))) return;
      restoreCodeOrigin(blob, { ...origin,
        ...(typeof meta.sourceOrigin === 'string' ? { sourceOrigin: meta.sourceOrigin } : {}),
        ...(typeof meta.digest === 'string' ? { digest: meta.digest } : {}),
      }, requestedUrl);
    }
    // Missing metadata is deliberately UNKNOWN: retain old bytes without another GET.
  } catch { /* corrupt/legacy metadata cannot grant trust */ }
}

/** Read verified network bytes and replace any host-supplied provenance header. */
export async function readCacheResponse(response: Response, persist: boolean, requested?: string): Promise<{ blob: Blob; forCache: Response | null }> {
  const bytes = await readTrackedBody(response, { stream: false });
  const origin = await parserByteOrigin(byteOriginOf(bytes), { buffer: bytes, recoveredByRefetch: false }, requested);
  const blob = new Blob([bytes], { type: response.headers.get('content-type') ?? '' });
  carryByteOrigin(blob, origin);
  const headers = new Headers(response.headers);
  headers.set(ORIGIN_HEADER, JSON.stringify(origin));
  const forCache = persist ? new Response(blob, { status: response.status, statusText: response.statusText, headers }) : null;
  return { blob, forCache };
}

/** Stream a document once, including responses expanded by transfer decoding. */
export async function streamDocumentBody(body: ReadableStream<Uint8Array>, len: number,
  onProgress?: (loaded: number, total: number) => void): Promise<ArrayBuffer> {
  const buf = new Uint8Array(len);
  const reader = body.getReader();
  let offset = 0;
  let overflow: Uint8Array | null = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.byteLength > len) {
      // More bytes than content-length (compressed transfer-encoding).
      const parts: Uint8Array[] = [buf.slice(0, offset), value];
      let total = offset + value.byteLength;
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        parts.push(r.value);
        total += r.value.byteLength;
      }
      overflow = new Uint8Array(total);
      let o = 0;
      for (const c of parts) { overflow.set(c, o); o += c.byteLength; }
      break;
    }
    buf.set(value, offset);
    offset += value.byteLength;
    onProgress?.(offset, len);
  }
  if (overflow) return overflow.buffer as ArrayBuffer;
  if (offset === len) return buf.buffer as ArrayBuffer;
  throw new Error(`incomplete download (${offset}/${len} bytes)`);
}

/** Validate the actual parser input before recording any build evidence. */
export async function checkParserInput(
  origin: ByteOrigin, verified: { buffer: ArrayBuffer; recoveredByRefetch: boolean },
  requested: string | undefined, opening: CodeOpening | undefined, encrypted: boolean | undefined,
  binding: CodeEvidence | undefined, proofOf: (origin: ByteOrigin) => CodeEvidence | undefined,
  matchesRequest: (url: string, requested: string) => boolean,
) {
  const proof = proofOf(origin);
  const digest = await digestOfBytes(verified.buffer);
  if (opening?.closed || proof?.opening?.closed
    || (requested && binding && binding !== proof)
    || (proof && (proof.digest !== digest || proof.length !== verified.buffer.byteLength
      || (requested && !matchesRequest(proof.transport ?? proof.url, requested))
      || (opening && proof.opening && opening !== proof.opening)))
    || (requested && origin.digest && origin.sourceUrl && !matchesRequest(origin.sourceUrl, requested))
    || (origin.digest && origin.digest !== digest)
    || (verified.recoveredByRefetch && encrypted && !proof?.encrypted)) {
    throw new Error('Document source or content changed before parsing');
  }
  const result = Object.freeze({ ...origin, ...(digest ? { digest } : {}) });
  if (proof) {
    const owner = opening ?? proof.opening;
    const manifest = owner?.manifest;
    const bundled = !proof.baseDigest && /\.glb(?:[?#]|$)/i.test(proof.url)
      ? await bundledEvidence(proof, manifest, manifest && proofOf(manifest)) : undefined;
    if (owner?.closed) throw new Error('Project closed during read');
    return { result, checked: { ...proof, opening: owner, bundled } };
  }
  return { result, checked: undefined };
}
