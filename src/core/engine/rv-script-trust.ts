// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Only HTTP reads prove code origin, independently of Live (plugins 5a, D-Beleg).
 */

import { digestOfBytes } from '../share/rv-share-trust-store';
import {
  isConnectOrLoopback, requiresConnectAllowlist, SHARED_HOSTED_ORIGIN, viewerBuildDirectory,
} from './rv-page-origin-kind';
import { getAppConfig } from '../rv-app-config';
import type { ContentCodePolicy } from './rv-content-code-trust';

export const contentCodeTrust: ContentCodePolicy = { revision: 0 };

export type ByteOriginClass = 'same-origin-http' | 'local-input' | 'foreign-or-unknown';

/** Runtime metadata only: never serialized into GLB extras or node identity. */
export interface ByteOrigin {
  readonly originClass: ByteOriginClass;
  readonly sourceUrl: string | null;
  readonly sourceOrigin?: string;
  readonly digest?: string;
}

/** The script preference covers verified deploy bytes and explicit local input only. */
export function allowsSameOriginScripts(origin: ByteOrigin | undefined, allowScripts: boolean): boolean {
  return allowScripts && (origin?.originClass === 'same-origin-http' || origin?.originClass === 'local-input');
}

export const UNKNOWN_BYTE_ORIGIN: ByteOrigin = Object.freeze({
  originClass: 'foreign-or-unknown', sourceUrl: null,
});
const byteOrigins = new WeakMap<object, ByteOrigin>();
const localInputUrls = new Set<string>();

/** A backend-owned object URL with a known local file/store read behind it. */
export function registerLocalInputUrl(url: string): () => void {
  localInputUrls.add(url);
  return () => { localInputUrls.delete(url); };
}

export function byteOriginOf(value: object | null | undefined): ByteOrigin {
  return value ? byteOrigins.get(value) ?? UNKNOWN_BYTE_ORIGIN : UNKNOWN_BYTE_ORIGIN;
}

/** Internal transport through caches, clones and placements. Content cannot set it. */
export function carryByteOrigin(value: object, origin: ByteOrigin): void {
  byteOrigins.set(value, copyOrigin(origin));
}

function pageOrigin(): string | null {
  try { return typeof location === 'undefined' ? null : location.origin; } catch { return null; }
}

/** URL comparison only. Callers must supply a verified byte source, not an identity. */
export function isSameOriginBytes(fetchedUrl: string | null, origin = pageOrigin()): boolean {
  if (!fetchedUrl || !origin) return false;
  try {
    const url = new URL(fetchedUrl, `${origin}/`);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === origin;
  } catch { return false; }
}

export function classifyByteOrigin(sourceUrl: string | null, localInput = false, origin = pageOrigin()): ByteOrigin {
  if (localInput) return { originClass: 'local-input', sourceUrl: null };
  let sourceOrigin: string | undefined;
  try {
    const url = new URL(sourceUrl!);
    if (url.protocol === 'http:' || url.protocol === 'https:') sourceOrigin = url.origin;
  } catch { /* unknown is not local */ }
  return {
    originClass: isSameOriginBytes(sourceUrl, origin) ? 'same-origin-http' : 'foreign-or-unknown',
    sourceUrl, ...(sourceOrigin ? { sourceOrigin } : {}),
  };
}

/** Only file/folder/browser-store read boundaries may mark bytes as local input. */
export function markLocalInputBytes(bytes: ArrayBuffer): ArrayBuffer {
  carryByteOrigin(bytes, classifyByteOrigin(null, true));
  return bytes;
}

export async function readLocalInput(file: Blob): Promise<ArrayBuffer> {
  return markLocalInputBytes(await file.arrayBuffer());
}

/** URL leases expire with the opening (plugins 5a, D-Beleg). */
export interface CodeOpening {
  manifest: ByteOrigin;
  closed: boolean;
  releases: Set<() => void>;
}

export interface CodeEvidence {
  bundled?: { manifest?: ByteOrigin };
  url: string;
  digest: string;
  offset: number;
  length: number;
  encrypted?: boolean;
  opening?: CodeOpening;
  transport?: string;
  documentId?: string;
  relativePath?: string;
  baseDigest?: string;
}

const evidence = new WeakMap<ByteOrigin, CodeEvidence>();
const objectUrls = new Map<string, CodeEvidence>();
const remoteDrafts = new WeakSet<ByteOrigin>();

/** Keep Live unchanged on resume (plugins 5a, D-5a). */
export function markRemoteDraft(bytes: ArrayBuffer): void {
  remoteDrafts.add(byteOriginOf(bytes));
}

export function localCodeInput(origin: ByteOrigin): boolean {
  return origin.originClass === 'local-input' && !remoteDrafts.has(origin) && !codeOpeningOf(origin);
}

function copyOrigin(origin: ByteOrigin, proof = evidence.get(origin), metadata = origin): ByteOrigin {
  const copy = Object.freeze({ ...metadata });
  if (proof) evidence.set(copy, proof);
  if (remoteDrafts.has(origin)) remoteDrafts.add(copy);
  return copy;
}

function httpUrl(value: string | null): URL | null {
  try {
    const url = new URL(value ?? '');
    return /^https?:$/.test(url.protocol) ? url : null;
  } catch { return null; }
}

function matchesRequest(actual: string, requested: string): boolean {
  try {
    const expected = new URL(requested, typeof location === 'undefined' ? undefined : location.href);
    expected.hash = '';
    // Cache keys ignore URL fragments (plugins 5a, D-Beleg).
    const fragment = actual.indexOf('#');
    return expected.href === (fragment < 0 ? actual : actual.slice(0, fragment));
  } catch { return false; }
}

/** Never let a fallback route expand the project directory (plugins 5a, D-sec3c-build-base). */
function inConfiguredProject(url: URL, page: URL, deploy: URL | null): boolean {
  const configured = getAppConfig().projectUrl?.trim();
  if (!configured) return false;
  const project = new URL(configured, deploy ?? page.origin);
  const directory = project.pathname.replace(/\/?$/, '/');
  return project.origin === page.origin && directory !== '/' && url.pathname.startsWith(directory);
}

function connectServedPath(url: URL, page: URL): boolean {
  const path = url.pathname;
  if (path === '/' || path === '/index.html' || path.startsWith('/assets/') || path.startsWith('/p/')) return true;
  const deploy = viewerDeploy(page);
  return (deploy !== null && path.startsWith(deploy.pathname)) || inConfiguredProject(url, page, deploy);
}

type CodeRealm = 'sandbox' | 'page' | 'bundle';

/** Exclude CONNECT and arbitrary fallback paths (plugins 5a, D-sec3c-build-base). */
function viewerDeploy(page: URL): URL | null {
  const directory = viewerBuildDirectory();
  return directory?.origin === page.origin && directory.pathname !== '/' && !isConnectOrLoopback(page)
    ? directory : null;
}

/** Cross-origin code requires sandboxing (plugins 5a.1 (proposed), D-sec-f1-page-realm). */
export function trustedCodeUrl(value: string, viewer = pageOrigin(), realm: CodeRealm = 'sandbox'): boolean {
  const page = httpUrl(viewer), url = httpUrl(value);
  if (!page || !url) return false;
  try {
    const connect = requiresConnectAllowlist(page, getAppConfig().selfHosted);
    if (url.origin !== page.origin && (realm !== 'sandbox' || connect || url.origin !== SHARED_HOSTED_ORIGIN)) return false;
    const sharedSandbox = page.origin === SHARED_HOSTED_ORIGIN && realm === 'sandbox' && !connect;
    if (!sharedSandbox && /%(?:25|2f|5c)/i.test(url.pathname)) return false;
    const decoded = decodeURIComponent(url.pathname).replaceAll('\\', '/');
    // Proxies may rewrite ambiguous paths (plugins 5a, D-sec3c-review).
    if (connect && /;|\/\.\./.test(decoded)) return false;
    const path = new URL(url.origin + decoded);
    if (path.origin !== url.origin || /^\/+project-folders(?:\/|$)/i.test(path.pathname)
      || /%(?:25|2f|5c)/i.test(path.pathname)) return false;
    const sharedPageCode = realm !== 'sandbox' && page.origin === SHARED_HOSTED_ORIGIN;
    if (sharedPageCode) {
      const deploy = realm === 'bundle' ? viewerDeploy(page) : null;
      return deploy !== null && url.pathname.startsWith(deploy.pathname);
    }
    return !connect || connectServedPath(url, page);
  } catch { return false; }
}

/** Refetch cannot drop encryption (plugins 5a, D-5a). */
export function assertServedDocument(origin: ByteOrigin, encrypted: boolean): void {
  if (encrypted && httpUrl(origin.sourceUrl) && !evidence.get(origin)?.encrypted) {
    throw new Error('Missing encrypted document envelope');
  }
}

export function codeOpeningOf(origin: ByteOrigin): CodeOpening | undefined {
  return evidence.get(origin)?.opening;
}

export function codeSourceOf(origin: ByteOrigin, realm: CodeRealm = 'sandbox'): string | undefined {
  // A URL can identify a prompt but cannot grant trust (plugins 5a, D-Beleg).
  const source = evidence.get(origin)?.url ?? origin.sourceUrl;
  const url = httpUrl(source);
  // Unlisted CONNECT routes lack a grant identity (plugins 5a, D-sec-f2-connect-allowlist).
  if (url && url.origin === pageOrigin()
    && requiresConnectAllowlist(url, getAppConfig().selfHosted)
    && !trustedCodeUrl(url.href, url.origin, realm)) return undefined;
  return url?.origin;
}

function trustedInRealm(origin: ByteOrigin, viewer: string | null, realm: CodeRealm): boolean {
  const proof = evidence.get(origin);
  if (!proof || proof.opening?.closed) return false;
  const opening = proof.opening;
  const bundled = realm !== 'page' && proof.bundled && httpUrl(viewer)?.origin === httpUrl(proof.url)?.origin;
  if (!bundled && !trustedCodeUrl(proof.url, viewer, realm)) return false;
  return !opening || (bundled && proof.bundled?.manifest === opening.manifest)
    || trustedInRealm(opening.manifest, viewer, realm);
}

/** Sandbox only (plugins 5a, D-5a). */
export function trustedCodeOrigin(origin: ByteOrigin, viewer = pageOrigin()): boolean {
  return trustedInRealm(origin, viewer, 'sandbox');
}

export function trustedPageCodeOrigin(origin: ByteOrigin, realm: 'page' | 'bundle' = 'page'): boolean {
  return trustedInRealm(origin, pageOrigin(), realm);
}

export function sharedHostedPage(): boolean {
  return pageOrigin() === SHARED_HOSTED_ORIGIN;
}

/** IDs can repeat across directories (plugins 5a, D-sec3-grant-key). */
export function manifestDirectory(opening: CodeOpening): URL | undefined {
  const manifest = evidence.get(opening.manifest);
  return manifest && !opening.closed ? new URL('.', manifest.url) : undefined;
}

/** Confine grants to the manifest directory (plugins 5a, D-sec3-grant-key). */
export function hostedProjectInput(opening: CodeOpening, origin: ByteOrigin): boolean {
  const directory = manifestDirectory(opening), input = evidence.get(origin);
  if (!directory || !input || input.opening !== opening) return false;
  return directory.origin === SHARED_HOSTED_ORIGIN && input.url.startsWith(directory.href)
    && trustedCodeOrigin(origin);
}

/** Blob reads retain authentication (plugins 5a, D-Beleg). */
export function hasAuthenticatedEnvelope(origin: ByteOrigin): boolean {
  return evidence.get(origin)?.encrypted === true;
}

export function codeMatchesRef(origin: ByteOrigin, jsRef: string): boolean {
  const proof = evidence.get(origin);
  return !proof?.opening || proof.relativePath === jsRef;
}

export function bindCodeOpening(bytes: ArrayBuffer, opening: CodeOpening, documentId?: string, relativePath?: string): void {
  const origin = byteOriginOf(bytes), proof = evidence.get(origin);
  if (proof) byteOrigins.set(bytes, copyOrigin(origin, { ...proof, opening, documentId, relativePath }));
}

/** Fingerprint the original input to bind edits (plugins 5a, D-5a). */
export function draftSource(origin: ByteOrigin): { url: string; digest: string; documentId?: string } | null {
  const proof = evidence.get(origin);
  if (!proof || !trustedCodeOrigin(origin)) return null;
  return { url: proof.url, digest: proof.baseDigest ?? proof.digest, documentId: proof.documentId };
}

export async function carryDraftOrigin(bytes: ArrayBuffer, source: ByteOrigin): Promise<void> {
  const proof = evidence.get(source);
  const digest = await digestOfBytes(bytes);
  if (!proof || !digest || !trustedCodeOrigin(source)) return;
  byteOrigins.set(bytes, copyOrigin(byteOriginOf(bytes), {
    ...proof, bundled: undefined, transport: undefined, baseDigest: proof.digest, digest, offset: 0, length: bytes.byteLength,
  }));
}

/** Only responses prove cache origin (plugins 5a, D-Beleg). */
export function restoreCodeOrigin(blob: Blob, origin: ByteOrigin, requested: string): void {
  carryByteOrigin(blob, origin);
  if (!origin.digest || !origin.sourceUrl || !httpUrl(origin.sourceUrl)
    || !matchesRequest(origin.sourceUrl, requested)) return;
  evidence.set(byteOriginOf(blob), { url: origin.sourceUrl, length: blob.size, offset: 0, digest: origin.digest });
}

export async function checkCodeBytes(origin: ByteOrigin, buffer: ArrayBuffer, requested?: string): Promise<void> {
  const proof = evidence.get(origin);
  if (!proof) return;
  if (proof.opening?.closed || (requested && !matchesRequest(proof.transport ?? proof.url, requested))
    || proof.length !== buffer.byteLength || proof.digest !== await digestOfBytes(buffer)) {
    throw new Error('Document source or content changed');
  }
}

/** All frames must verify (plugins 5a, D-5a). */
export async function authenticatedBytes(input: ArrayBuffer | Uint8Array, plain: ArrayBuffer, requested: string): Promise<void> {
  const view = input instanceof Uint8Array ? input : new Uint8Array(input);
  const origin = byteOriginOf(view.buffer);
  const proof = evidence.get(origin);
  if (!proof) {
    const { digest: _envelopeDigest, ...source } = origin;
    byteOrigins.set(plain, copyOrigin(origin, proof, source));
    return;
  }
  await checkCodeBytes(origin, view.buffer as ArrayBuffer, requested);
  const digest = await digestOfBytes(plain);
  if (!digest) throw new Error('Cannot verify decrypted content');
  // Both parser checks need the plaintext digest (plugins 5a, D-Beleg).
  const plainOrigin = origin.digest ? { ...origin, digest } : origin;
  byteOrigins.set(plain, copyOrigin(origin, { ...proof, bundled: undefined, encrypted: true, offset: 0, length: plain.byteLength, digest }, plainOrigin));
}

/** Tie blob proof to the opening for safe release (plugins 5a, D-Beleg). */
export async function createDocumentUrl(bytes: Uint8Array, opening: CodeOpening): Promise<{ url: string; release(): void }> {
  const origin = byteOriginOf(bytes.buffer);
  const proof = evidence.get(origin);
  const body = bytes.slice();
  const digest = await digestOfBytes(body.buffer);
  if (opening.closed || !digest || (proof && (proof.offset !== bytes.byteOffset
    || proof.length !== bytes.byteLength || digest !== proof.digest))) throw new Error('Invalid document bytes');
  const url = URL.createObjectURL(new Blob([body]));
  if (proof) objectUrls.set(url, { ...proof, opening, transport: url });
  const release = (): void => {
    if (!opening.releases.delete(release)) return;
    objectUrls.delete(url);
    URL.revokeObjectURL(url);
  };
  opening.releases.add(release);
  return { url, release };
}

/** Recovery can replace the source (plugins 5a, D-Beleg). */
export async function parserByteOrigin(
  initial: ByteOrigin,
  verified: { buffer: ArrayBuffer; recoveredByRefetch: boolean },
  requested?: string,
  opening?: CodeOpening,
): Promise<ByteOrigin> {
  const origin = verified.recoveredByRefetch ? byteOriginOf(verified.buffer) : initial;
  const generation = contentCodeTrust.revision;
  const { checkParserInput } = await import('./rv-asset-cache-origin');
  const { result, checked } = await checkParserInput(origin, verified, requested, opening,
    evidence.get(initial)?.encrypted, requested ? objectUrls.get(requested) : undefined,
    token => evidence.get(token), matchesRequest);
  if (checked) evidence.set(result, checked);
  if (remoteDrafts.has(origin)) remoteDrafts.add(result);
  carryByteOrigin(verified.buffer, result);
  // A mismatched Live URL cannot prove library origin (plugins 5a, D-Beleg).
  if (requested && origin.sourceUrl && !matchesRequest(origin.sourceUrl, requested)) return result;
  try { await (await import('./rv-content-code-trust')).recordTrustedGlbCode(verified.buffer, result, generation); }
  catch (e) { console.warn('[code-consent] trusted-code intake skipped:', e); }
  return result;
}

const nativeUrl = (() => {
  try { return Object.getOwnPropertyDescriptor(Response.prototype, 'url')?.get ?? null; } catch { return null; }
})();
const nativeRedirected = (() => {
  try { return Object.getOwnPropertyDescriptor(Response.prototype, 'redirected')?.get ?? null; } catch { return null; }
})();
const fetchedBytes = new WeakMap<ArrayBuffer, string>();

/** Token the buffer with the response's final URL — genuine, non-redirected responses only. */
export function recordFetchedBytes(buffer: ArrayBuffer, response: Response): void {
  try {
    if (!nativeUrl || !nativeRedirected || typeof Response === 'undefined' || !(response instanceof Response)) return;
    const url = nativeUrl.call(response) as unknown;
    if (typeof url !== 'string' || url === '') return;
    if (nativeRedirected.call(response) !== false) {
      // Display the final host, but a redirect never supplies an HTTP trust token.
      const sourceOrigin = new URL(url).origin;
      carryByteOrigin(buffer, { ...UNKNOWN_BYTE_ORIGIN, sourceOrigin });
      return;
    }
    fetchedBytes.set(buffer, url);
    carryByteOrigin(buffer, classifyByteOrigin(url, localInputUrls.has(url)));
  } catch { /* no token */ }
}

/**
 * Read a response body into ONE fresh `ArrayBuffer` and token it with the
 * response's final URL ({@link fetchedUrlOf}). The only way a buffer gets a
 * token: the bytes are always the body this function read itself, so a caller
 * cannot attach a real response's URL to bytes of its own.
 *
 * With a `content-length` and a readable stream the body is streamed into a
 * pre-sized buffer (`onProgress(loaded, total)`); a longer stream (compressed
 * transfer) falls back to a growable collector; a short one throws
 * `incomplete download`. Without length/stream (or `stream: false`: plain
 * `arrayBuffer()`), `onNoProgress()` fires once.
 */
export async function readTrackedBody(
  resp: Response,
  hooks: { onProgress?: (loaded: number, total: number) => void; onNoProgress?: () => void; stream?: boolean } = {},
): Promise<ArrayBuffer> {
  const len = hooks.stream === false ? 0 : parseInt(resp.headers?.get?.('content-length') || '0', 10);
  let out: ArrayBuffer;
  if (resp.body && len > 0) {
    const { streamDocumentBody } = await import('./rv-asset-cache-origin');
    out = await streamDocumentBody(resp.body, len, hooks.onProgress);
  } else {
    hooks.onNoProgress?.();
    out = await resp.arrayBuffer();
  }
  recordFetchedBytes(out, resp);
  const url = fetchedUrlOf(out);
  const origin = byteOriginOf(out);
  if (url && origin.originClass !== 'local-input') {
    const binding = objectUrls.get(url);
    if (binding) evidence.set(origin, binding);
    else if (httpUrl(url)) {
      const digest = await digestOfBytes(out);
      if (digest) evidence.set(origin, { url, digest, offset: 0, length: out.byteLength });
    }
  }
  return out;
}

/** The final URL a fetch recorded for exactly this buffer, or null. */
export function fetchedUrlOf(buffer: ArrayBuffer | null | undefined): string | null {
  return buffer ? fetchedBytes.get(buffer) ?? null : null;
}

/**
 * The provenance of the buffer the parser actually reads, after signature
 * verification. A recovery re-fetch (`recoveredByRefetch`) is a REPLACEMENT
 * buffer: it carries only its own token (or none) — never the original's.
 * Otherwise the parsed bytes are the original buffer (the signature worker
 * transfers that same memory back as a new `ArrayBuffer` object, which is why
 * the original token is read before verification).
 */
export function parsedBufferSourceUrl(
  initialSourceUrl: string | null,
  verified: { buffer: ArrayBuffer; recoveredByRefetch: boolean },
): string | null {
  return verified.recoveredByRefetch ? fetchedUrlOf(verified.buffer) : initialSourceUrl;
}

/**
 * Did an applied `.kin.json` sidecar write anything into the document's
 * extras (`applyKinematicsSpec` report)? A sidecar that changed the document
 * bars share-main (plugins 5a, D-5a). One that applied
 * nothing (no matching targets, empty spec) does not.
 */
export function sidecarChangedDocument(report: { applied: Record<string, number> }): boolean {
  return Object.values(report.applied).some((n) => n > 0);
}


/** What the viewer knows about where the current model's bytes came from. */
export interface ModelLoadSource {
  /** Separate code from Live (plugins 5a, D-5a). */
  codeOrigin?: ByteOrigin;
  shareLoad?: boolean;
  originClass?: ByteOriginClass;
  /** Final URL a fetch recorded for the loaded buffer ({@link fetchedUrlOf}), or null. */
  sourceUrl: string | null;
  /** The URL the document IS (`identityUrl ?? url`) — informational only. */
  identityUrl: string;
  /** rv-extras overrides were applied during the load. */
  hasOverlay: boolean;
  /** Scene edits of any kind (placements added/moved/removed, nodes, …) were applied. */
  hasPlacementEdits: boolean;
  /** Asset-editor load (`preserveHierarchy` / `preserveAuthoringHierarchy`). */
  authoring: boolean;
  /** Editor document load; unlike preserveHierarchy alone, excludes runtime binding. */
  preserveAuthoringHierarchy?: boolean;
  /** The load ran under an untrusted context (for example a plain share). */
  untrusted: boolean;
  /** The main document came from the share boot's key + password decryptor. */
  encryptedShare?: boolean;
  /** A `.kin.json` sidecar changed the document's extras during the load. */
  hasSidecar: boolean;
}

export interface ScriptTrustDecision {
  trusted: boolean;
  /** Short reason for the log line. */
  reason: string;
}

// Legacy observers still consume registry paths (plugins 5a, D-5a).
/** Folder below the deploy base that every bundled project lives in. */
export const SCRIPT_TRUST_BUNDLED_PROJECTS_PREFIX = 'projects/';
const BUNDLED_ROOT_RE = /^projects\/[a-z0-9][a-z0-9-]{1,62}\/$/;

/** What the registry of bundled projects has told the trust gate so far. */
export interface BundledScriptRoots {
  /** True once the registry settled (loaded, failed or timed out). */
  ready: boolean;
  /** Base-relative folders, e.g. `projects/sample-cell/`. */
  roots: readonly string[];
}

let bundledRoots: BundledScriptRoots = Object.freeze({ ready: false, roots: Object.freeze([]) as readonly string[] });
const bundledRootListeners = new Set<() => void>();

/** Folder names carry no byte evidence (plugins 5a, D-Beleg). */
export function setBundledScriptRoots(next: BundledScriptRoots): void {
  const roots = Object.freeze([...new Set(next.roots.filter(r => typeof r === 'string' && BUNDLED_ROOT_RE.test(r)))]);
  bundledRoots = Object.freeze({ ready: next.ready === true, roots });
  for (const listener of [...bundledRootListeners]) {
    try { listener(); } catch (e) { console.warn('[script-trust] bundled-roots listener threw:', e); }
  }
}

/** Registry snapshot. */
export function getBundledScriptRoots(): BundledScriptRoots {
  return bundledRoots;
}

/** Subscribe to {@link setBundledScriptRoots}. Returns the unsubscribe. */
export function onBundledScriptRootsChange(listener: () => void): () => void {
  bundledRootListeners.add(listener);
  return () => { bundledRootListeners.delete(listener); };
}

/** Paths cannot prove bytes (plugins 5a, D-Beleg). */
export function bundledDemoScriptTrust(
  src: ModelLoadSource | null,
  env: { pageHref?: string | null; baseUrl?: string; bundledRoots?: BundledScriptRoots } = {},
): ScriptTrustDecision {
  if (!src) return { trusted: false, reason: 'no load source' };
  if (src.shareLoad || (src.untrusted && !src.codeOrigin)) return { trusted: false, reason: 'untrusted share load' };
  const page = env.pageHref === undefined ? pageOrigin() : env.pageHref;
  return src.codeOrigin && trustedCodeOrigin(src.codeOrigin, page)
    ? { trusted: true, reason: 'verified document origin' }
    : { trusted: false, reason: 'unverified document origin' };
}

// ─── Share links (plan-2327 F6) ──────────────────────────────────────────

/**
 * Per-load script trust a caller hands to `RVViewer.loadModel({ scriptTrust })`,
 * copied into `LoadResult.scriptTrust` before plugin `onModelLoaded`.
 *
 * `'share-main'` — the `?glb=` share boot (`rv-share-boot.ts`, every path:
 * opaque `s:<id>`, own URL, encrypted). The sender chose to show a RUNNING
 * machine, so the scripts of the shared document run without `?scripts`.
 * What this does NOT open (enforced by `WebComponentPlugin`):
 *  - the session-wide `allowScripts` (`main.ts` keeps `?scripts` closed under
 *    `?glb=`, so `&scripts` cannot widen a share to placed content);
 *  - placed content (planner placements, nested references) and every
 *    `AssetReference` subtree, embedded ones included — a flat export inlines
 *    a foreign asset under an embedded reference, and that asset is not the
 *    sender's document;
 *  - live binding / interface auto-connect: these follow the load's own trust.
 *    Thomas, 2026-12-14: key + password decryption grants session live trust.
 * A load without the option carries no trust (a new `LoadResult`), and a load
 * that fails never reaches `onModelLoaded`, so it leaves none behind.
 */
export type LoadScriptTrust = 'share-main';

/**
 * The script-trust decision for the MAIN document of a load: the share rule
 * ({@link LoadScriptTrust}) first, else {@link bundledDemoScriptTrust}. Pure.
 *
 * A share load is trusted only while its source facts are the share boot's own:
 * an authoring load, overlay, scene edits or a sidecar that changed the
 * document turn it back into a modified document (the boot sets none of them —
 * `selfContained` disables the sidecar probe).
 */
export function documentScriptTrust(
  src: ModelLoadSource | null,
  scriptTrust: LoadScriptTrust | undefined,
  env: { pageHref?: string | null; baseUrl?: string } = {},
): ScriptTrustDecision {
  if (scriptTrust === 'share-main') {
    if (!src) return { trusted: false, reason: 'no load source' };
    if (src.authoring) return { trusted: false, reason: 'authoring load' };
    if (src.hasOverlay || src.hasPlacementEdits || src.hasSidecar) return { trusted: false, reason: 'modified document' };
    return { trusted: true, reason: 'shared link (main document only)' };
  }
  return bundledDemoScriptTrust(src, env);
}
