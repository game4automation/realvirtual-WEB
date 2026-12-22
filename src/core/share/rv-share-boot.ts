// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Foreign-reference audit (plan-2250 Phase 2): RVViewer.loadModel defers
 * non-embedded AssetReference nodes to PlacementInstancer / ModelCache. Their
 * paths (including absolute URLs) and catalog/source ids can resolve to foreign
 * hosts, recursively. rv-scene-loader's GLTFLoader also follows buffer/image
 * uri fields even with an empty resource path; absolute URLs still work.
 * Therefore shares must be self-contained: inspect the JSON BEFORE loadModel
 * (after decryption for RVE1), refuse all non-embedded references and external
 * buffer/image URIs, and disable adjacent sidecar probes. Refusing even relative
 * references avoids catalog resolution and redirects before an origin is known.
 * Embedded references and data URIs need no additional network request.
 */

/**
 * Booting the page from `?glb=` (plan-386 §2.5b).
 *
 * ## The one rule this file exists to enforce
 *
 * **It calls `RVViewer.loadModel()` directly.** Not `main.ts`'s `loadModel()`
 * hull, and not `sceneStore.openBuiltin()`.
 *
 * That is not a stylistic preference. The verification of 2026-08-08 answered
 * R4 with "yes, and twice": the hull writes `LS_KEY_MODEL` *and*, since
 * plan-397, calls `sceneStore.markGlbActive()` — two separate ways for a
 * visitor's own last-model entry and active-scene pointer to be overwritten by
 * a link somebody mailed him. `openBuiltin()` persists a per-base draft on top
 * of that. F7 says a shared link leaves **nothing** behind, and the only way to
 * guarantee that is to enter below all three.
 *
 * The guard test `share_DoesNotWriteAnyKey` runs with `rv-scenes/*` and
 * `LS_KEY_MODEL` pre-filled and asserts both survive untouched, precisely
 * because "we did not call the writing function" is a property that a future
 * refactor can quietly remove.
 *
 * ## Trust
 *
 * Plain and link-key shares run locally without automatic external bindings.
 * Thomas, 2026-12-14 (plan-560): opening an encrypted share with the key
 * fragment and password enables external bindings, interface auto-connect
 * and CONNECT streaming for this session only. No transport reads or writes
 * the trust store.
 *
 * Scripts (plan-2327 F6): every path — opaque `s:<id>`, own URL, encrypted —
 * loads with `scriptTrust: 'share-main'`, so the shared document's own
 * `WebComponent` scripts run. Only a verified package extends this to its
 * documents, scoped to this open. The session-wide script gate stays closed.
 */

import type { Object3D } from 'three';
import type { DocumentOpenContext } from '../engine/rv-document-open';
import type { ReceiverOpenOptions } from './rv-receiver-lock';
import { shareTierPolicy } from './rv-share-policy';
import { parseGlbParam, resolveShareBootTarget, type ResolvedShareTarget } from './rv-share-target';
import {
  digestOfBytes, shareTrustKeyForId, shareTrustKeyForUrl,
} from './rv-share-trust-store';
import type { ModelProvenance } from '../rv-model-provenance';
import type { LoadScriptTrust } from '../engine/rv-script-trust';
import {
  fetchSharedGlb,
  describeShareFetchError,
  ShareFetchError,
  SHARE_DECRYPT_MESSAGES,
  type FetchSharedGlbOptions,
  type SharedGlbPayload,
} from './rv-share-fetch';
import { toShareDecryptFetchError } from './rv-share-download';
import { getSharedGlbDecryptor, ShareDecryptError } from './rv-share-decrypt';
import { isEncryptedEnvelope, KDF_LINK_KEY } from '../persistence/rv-crypto-format';
import { applyResolvedShareInfo, buildSharedGlbInfo, filenameFromUrl, originHostOf, parseShareMeta } from './rv-share-meta';
import { beginSharedGlbLoad, setSharedGlb, failSharedGlb, clearSharedGlb, getSharedGlbSnapshot } from './rv-share-store';
import type { EmbeddedOrigin } from '../engine/rv-glb-flatten';
import { defaultSceneExtras, parseGlbChunks } from '../persistence/rv-glb-chunks';
import { getAssetReference, getDeferredPlacement } from '../engine/rv-asset-reference';
import { clearProblemsOfCode, clearShareReferenceProblems, reportProblem, SHARE_EXTERNAL_REFERENCE_CODE } from '../hmi/problems-store';
import { getFragmentRoomKey, getFragmentSecret } from '../hmi/password-gate-state';
import { reportModelLoadEnd, reportModelLoadProgress, reportModelLoadStart } from '../hmi/model-load-progress-store';
import { isReleased } from '../rv-release-gate';
import type { ExclusiveReferenceSource } from '../engine/rv-reference-source';
import { isShareBundle, SHARE_BUNDLE_GENERATOR, sha256HexOf } from './rv-share-bundle';
import type { PackageViewer } from './rv-share-package-receive';

/**
 * The narrow slice of `RVViewer` this boot touches.
 *
 * Structural rather than the concrete class so the test can drive it with a
 * fake — and so the file cannot accidentally grow a dependency on the scene
 * store, which is the whole point (see above).
 */
export interface ShareBootViewer {
  loadModel(url: string, options: {
    data: ArrayBuffer;
    modelName?: string;
    trust: { trusted: boolean; sourceOrigin?: string };
    provenance?: ModelProvenance;
    identityUrl?: string;
    selfContained?: boolean;
    /** plan-2327 F6: every share load runs its MAIN document's scripts (rv-script-trust.ts). */
    scriptTrust?: LoadScriptTrust;
    openContext?: DocumentOpenContext;
    receiver?: ReceiverOpenOptions;
    /** plan-2810: a share package loads every reference from its exclusive source (plan-2812). */
    referenceSource?: ExclusiveReferenceSource;
  }): Promise<{ root?: Object3D } | undefined | void>;
  currentModelUrl?: string | null;
  beginDocumentOpen?(): number;
  readonly documentOpenId?: number;
  /** plan-2810: present on the real viewer; a package arms its session against it. */
  readonly placements?: { readonly referenceSource: ExclusiveReferenceSource | null };
  readonly currentModelRoot?: Object3D | null;
  whenSceneReady?(): Promise<unknown>;
}

export interface ShareBootOptions {
  /** Allocated before fetching/decrypting, so a later open supersedes these bytes. */
  openContext?: DocumentOpenContext;
  /** The early boot resolution, reused so a signed address is requested once. */
  target?: Promise<ResolvedShareTarget>;
  /** Forwarded to the fetch (byte budget, abort signal, injected fetch). */
  fetch?: FetchSharedGlbOptions;
  /** Provenance of embedded reference subtrees, when the caller knows it. */
  embeddedOrigins?: readonly EmbeddedOrigin[];
  /** Page query (tests); defaults to `location.search`. Includes the multiuser source marker. */
  search?: string;
}

/** plan-2620: the RVMU source refuses to run when its gate is closed. */
export const RVMU_NOT_AVAILABLE = 'Joining a shared session without the project is not available in this build.';

/**
 * Multiuser guest source (plan-2620 P4): `glbKind=rvmu-stream` selects a temporary observer.
 * Keys come only from the boot's fragment capture (`#rk=`, `#k=`, scrubbed before any request).
 * The receiver verifies the hash and waits for socket close before returning bytes.
 * Legacy blob invitations fail without a request.
 * The result then takes the ordinary plaintext path below (audit, untrusted load, nothing written).
 */
async function fetchRvmuPayload(url: string, options?: ShareBootOptions, isCurrent?: () => boolean): Promise<SharedGlbPayload | null> {
  const search = options?.search ?? (typeof location === 'undefined' ? '' : location.search);
  const kind = new URLSearchParams(search).get('glbKind');
  if (kind !== 'rvmu' && kind !== 'rvmu-stream') return null;
  if (!isReleased('multiuser.lan')) throw new ShareFetchError('invalid-url', RVMU_NOT_AVAILABLE);
  const share = await import('../multiuser/rv-mu-model-share');
  const roomKey = getFragmentRoomKey();
  const secret = getFragmentSecret();
  if (!roomKey || !secret || secret.length !== 32) {
    throw new ShareFetchError('link-incomplete', 'The invitation link is incomplete: its key part (after #) is missing. Open the full link again.');
  }
  reportModelLoadStart('Shared session model');
  try {
    const fetchOptions = {
      roomKey, secret, isCurrent,
      fetchImpl: options?.fetch?.fetchImpl, signal: options?.fetch?.signal,
      onProgress: (received: number, total: number) => { reportModelLoadProgress(received, total); options?.fetch?.onProgress?.(received); },
    };
    const { bytes } = kind === 'rvmu-stream' ? await share.fetchGuestStream(url, search, fetchOptions)
      : await share.fetchGuestBlob({ ...share.readGuestBlobParams(search)!, url }, fetchOptions);
    return { bytes, finalUrl: url, contentType: 'model/gltf-binary' };
  } catch (e) {
    if (isCurrent?.() !== false) reportModelLoadEnd();
    if (e instanceof ShareFetchError) throw e;
    throw new ShareFetchError('network', e instanceof Error ? e.message : 'The shared model could not be loaded.', { cause: e });
  }
}

export interface ShareBootResult {
  ok: boolean;
  /** Sentence to show the visitor when `ok` is false. */
  error?: string;
}

const activeShareBoots = new WeakMap<ShareBootViewer, AbortController>();

/**
 * Load the GLB named by a `?glb=` value and publish its info card.
 *
 * Never throws: a shared link that cannot be opened is a message on the card,
 * not an unhandled rejection in the boot sequence. Failure must keep the share
 * route active, so it cannot trigger a persisted ordinary-model fallback.
 */
export async function bootSharedGlb(
  viewer: ShareBootViewer,
  rawParam: string,
  options?: ShareBootOptions,
): Promise<ShareBootResult> {
  activeShareBoots.get(viewer)?.abort();
  const controller = new AbortController();
  activeShareBoots.set(viewer, controller);
  const signal = options?.fetch?.signal;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const openContext = options?.openContext ?? (viewer.beginDocumentOpen
    ? { openId: viewer.beginDocumentOpen(), completeOnLoad: true } : undefined);
  options = { ...options, openContext, fetch: { ...options?.fetch, signal: controller.signal } };
  beginSharedGlbLoad();
  const loadingSnapshot = getSharedGlbSnapshot();
  let sessionPayload: SharedGlbPayload | null = null;
  let loaded = false;
  clearShareReferenceProblems();
  try {
    // Parsed for the trust IDENTITY before resolving: the opaque id is the
    // stable anchor, while the resolved URL is short-lived and rotates.
    const target = parseGlbParam(rawParam);
    const resolved = await (options?.target ?? resolveShareBootTarget(rawParam));
    const url = resolved.url;
    const rvmuPayload = sessionPayload = await fetchRvmuPayload(url, options, () => !controller.signal.aborted && !shareOpenSuperseded(viewer, options));
    if (url.startsWith('rvmu-stream:') && !rvmuPayload) throw new ShareFetchError('invalid-url', 'The invitation link is incomplete.');
    const payload = rvmuPayload ?? await fetchSharedGlb(url, options?.fetch);

    if (payload.streamedKdf !== undefined || isEncryptedEnvelope(payload.bytes)) {
      return await bootEncryptedShare(viewer, resolved, payload, options);
    }

    // Only our own opaque share id is an "Open link"; a URL share keeps its trust record.
    const openLink = !rvmuPayload && target.kind === 'opaque' && isReleased('share.receiverChoice');
    if (isShareBundle(payload.bytes)) {
      // F26: a multiuser stream never carries a package (sender and receiver both refuse).
      if (rvmuPayload) throw new ShareFetchError('external-reference', 'A shared session cannot carry a model with placed assets.');
      await bootSharePackage(viewer, resolved, payload, payload.bytes, options, 'share-open');
      loaded = true;
      return { ok: true };
    }
    const digest = !rvmuPayload && isReleased('share.largeEnvelope')
      ? await sha256HexOf(new Uint8Array(payload.bytes)) : await digestOfBytes(payload.bytes);
    const linkMode = assertSelfContainedShare(payload.bytes);
    const sourceOrigin = originOf(payload.finalUrl).sourceOrigin;

    assertShareOpenCurrent(viewer, options);

    const result = await viewer.loadModel(payload.finalUrl, {
      data: payload.bytes,
      modelName: filenameFromUrl(payload.finalUrl),
      selfContained: true,
      scriptTrust: 'share-main',
      openContext,
      receiver: { demoViewer: shareTierPolicy(resolved.tier).viewerLock, linkMode },
      trust: { trusted: false, ...originOf(payload.finalUrl) },
      provenance: {
        trusted: false,
        source: openLink ? 'share-open' : target.kind === 'opaque' ? 'share' : 'own-url',
        ...(!openLink && { trustRecordKey: target.kind === 'opaque' ? shareTrustKeyForId(target.id) : shareTrustKeyForUrl(target.url) }),
        ...(digest ? { digest } : {}),
        ...(sourceOrigin ? { sourceOrigin } : {}),
      },
    });
    assertShareOpenCurrent(viewer, options);

    // `root` is the GLB's `gltf.scene`, so `scenes[0].extras` — and therefore
    // `rv_share` — is sitting on its userData (§2.4).
    const userData = (result && typeof result === 'object' && 'root' in result)
      ? (result as { root?: Object3D }).root?.userData
      : undefined;

    // Identity for the model selector and any later reload. Set here rather
    // than by the hull, which is the thing we are bypassing.
    viewer.currentModelUrl = payload.finalUrl;

    setSharedGlb(
      applyResolvedShareInfo(buildSharedGlbInfo({
        url: payload.finalUrl,
        userData,
        embeddedOrigins: options?.embeddedOrigins ?? readEmbeddedOrigins(userData),
        ...(rvmuPayload ? { encrypted: true } : {}),
      }), resolved),
      // An RVMU guest keeps no second plaintext copy on the card (F11); the viewer holds the model.
      rvmuPayload ? { ...payload, bytes: new ArrayBuffer(0) } : payload,
    );
    loaded = true;
    return { ok: true };
  } catch (e) {
    if (controller.signal.aborted || shareOpenSuperseded(viewer, options)) {
      if (getSharedGlbSnapshot() === loadingSnapshot) clearSharedGlb();
      return { ok: false, error: 'superseded' };
    }
    const message = describeShareFetchError(e);
    if (sessionPayload) reportModelLoadEnd();
    failSharedGlb(message);
    return { ok: false, error: message };
  } finally {
    if (!loaded && activeShareBoots.get(viewer) === controller) reportModelLoadEnd();
    if (sessionPayload && !loaded) {
      new Uint8Array(sessionPayload.bytes).fill(0);
      const share = await import('../multiuser/rv-mu-model-share');
      if (activeShareBoots.get(viewer) === controller) share.clearGuestBlobState();
    }
    signal?.removeEventListener('abort', abort);
    if (activeShareBoots.get(viewer) === controller) activeShareBoots.delete(viewer);
  }
}

/**
 * The encrypted branch of the boot (plan-560 §2.4).
 *
 * The decryptor is a SEAM: the public edition installs none and answers with a
 * sentence instead of loading ciphertext. A commercial build installs the
 * link-key and password paths. Only successful decryption with the
 * fragment key and password grants live trust. Reopening requires decryption
 * again, with no trust-store key or record (F10).
 *
 * A streamed open keeps only metadata on the card. Never expose the plaintext there.
 */
async function bootEncryptedShare(
  viewer: ShareBootViewer,
  resolved: ResolvedShareTarget,
  payload: SharedGlbPayload,
  options?: ShareBootOptions,
): Promise<ShareBootResult> {
  const kdf = payload.streamedKdf ?? new Uint8Array(payload.bytes)[5];
  const linkKey = kdf === KDF_LINK_KEY;
  if (kdf !== 0 && !(linkKey && isReleased('share.receiverChoice'))) {
    throw toShareDecryptFetchError(new ShareDecryptError('damaged', 'unsupported kdf'));
  }
  const decryptor = getSharedGlbDecryptor();
  if (!decryptor) {
    throw new ShareFetchError('encrypted-unsupported', SHARE_DECRYPT_MESSAGES['encrypted-unsupported']);
  }

  let plain: ArrayBuffer;
  try {
    if (payload.streamedKdf === undefined) plain = await decryptor(payload.bytes);
    else {
      plain = payload.bytes;
      payload = { finalUrl: payload.finalUrl, contentType: payload.contentType, bytes: new ArrayBuffer(0) };
    }
  } catch (e) {
    throw toShareDecryptFetchError(e);
  }

  assertShareOpenCurrent(viewer, options);
  const source = linkKey ? 'share-link-key' : 'share-encrypted';
  if (isShareBundle(plain)) {
    await bootSharePackage(viewer, resolved, payload, plain, options, source);
    return { ok: true };
  }
  const digest = isReleased('share.largeEnvelope') ? await sha256HexOf(new Uint8Array(plain)) : await digestOfBytes(plain);
  const linkMode = assertSelfContainedShare(plain);
  const sourceOrigin = originOf(payload.finalUrl).sourceOrigin;
  // `finalUrl` is usually a short-lived signed storage URL (fileshare 302 →
  // GCS). It is neither a name nor a place to look for neighbours: the
  // hierarchy titles the model from `currentModelUrl`, and the loader probes a
  // `<name>.kin.json` next to any `.glb` url (→ 403 against a signature).
  // So the loader gets the URL that was ASKED for (a fileshare `/file` route
  // is not `.glb`, no probe), and the identity is the finalUrl without its
  // query and without the `.rve` marker.
  const identityUrl = encryptedIdentityUrl(payload.finalUrl);
  assertShareOpenCurrent(viewer, options);
  const result = await viewer.loadModel(resolved.url, {
    data: plain,
    identityUrl,
    selfContained: true,
    scriptTrust: 'share-main',
    openContext: options?.openContext,
    receiver: { demoViewer: shareTierPolicy(resolved.tier).viewerLock, linkMode },
    modelName: filenameFromUrl(payload.finalUrl).replace(/\.rve$/i, ''),
    trust: { trusted: !linkKey, ...originOf(payload.finalUrl) },
    provenance: {
      trusted: !linkKey, source,
      ...(digest ? { digest } : {}),
      ...(sourceOrigin ? { sourceOrigin } : {}),
    },
  });
  assertShareOpenCurrent(viewer, options);

  const userData = (result && typeof result === 'object' && 'root' in result)
    ? (result as { root?: Object3D }).root?.userData
    : undefined;
  viewer.currentModelUrl = identityUrl;

  setSharedGlb(
    applyResolvedShareInfo(buildSharedGlbInfo({
      url: payload.finalUrl,
      userData,
      embeddedOrigins: options?.embeddedOrigins ?? readEmbeddedOrigins(userData),
      encrypted: true,
    }), resolved),
    payload,
  );
  return { ok: true };
}

/**
 * plan-2810 P1: open a share PACKAGE (container V1). Gate `share.placements`
 * (development) decides; with it closed the visitor gets a clear sentence. The
 * container is checked completely before anything loads (rv-share-bundle 2.3),
 * then the main document loads from `bytes(root)` under the opaque `rvpkg:` base
 * with the package as the exclusive reference source: no catalog, project or
 * network request. A streamed encrypted open keeps only metadata on the card.
 */
async function bootSharePackage(
  viewer: ShareBootViewer, resolved: ResolvedShareTarget, payload: SharedGlbPayload,
  plain: ArrayBuffer, options: ShareBootOptions | undefined,
  provenance: 'share-open' | 'share-link-key' | 'share-encrypted',
): Promise<void> {
  const encrypted = provenance !== 'share-open', trusted = provenance === 'share-encrypted';
  if (!isReleased('share.placements') || (!encrypted && !isReleased('share.receiverChoice'))) {
    const { SHARE_PACKAGE_NOT_AVAILABLE } = await import('./rv-share-package-receive');
    throw new ShareFetchError('external-reference', SHARE_PACKAGE_NOT_AVAILABLE);
  }
  const receive = await import('./rv-share-package-receive');
  clearProblemsOfCode('share-package'); // a new package open retires the previous open's refusals
  let pkg: Awaited<ReturnType<typeof receive.openSharePackage>>;
  try {
    pkg = await receive.openSharePackage(plain);
  } catch (e) {
    const message = `This shared package is damaged or incomplete and was not opened: ${e instanceof Error ? e.message : String(e)}`;
    // A17: the package producer's own code (ui-surfaces N1), one stable id per refusal reason.
    const reason = e instanceof receive.ShareBundleError ? e.detail.code : 'damaged';
    reportProblem({ id: `share-package:receive:${reason}`, code: 'share-package', severity: 'error', title: 'Shared package refused', detail: message });
    throw new ShareFetchError('external-reference', message);
  }
  const { source, manifest } = pkg;
  const root = source.rootDocumentId;
  const url = source.urlFor(root);
  const sourceOrigin = originOf(payload.finalUrl).sourceOrigin;
  assertShareOpenCurrent(viewer, options);
  if (viewer.placements) receive.beginSharePackageSession(viewer as PackageViewer, pkg, options?.openContext?.openId);
  try {
    // The verified package token already is the SHA-256 of the entire container.
    const digest = source.token;
    await viewer.loadModel(url, {
      data: source.bytes(root),
      referenceSource: source,
      selfContained: true,
      scriptTrust: 'share-main',
      openContext: options?.openContext,
      // A3: the package's export lock is part of the open from its first byte (D10).
      receiver: { demoViewer: shareTierPolicy(resolved.tier).viewerLock, linkMode: manifest.shareMeta.mode, exportLocked: true },
      modelName: manifest.shareMeta.name ?? filenameFromUrl(payload.finalUrl).replace(/\.rve$/i, ''),
      trust: { trusted, ...originOf(payload.finalUrl) },
      provenance: {
        trusted, source: provenance,
        ...(digest ? { digest } : {}),
        ...(sourceOrigin ? { sourceOrigin } : {}),
      },
    });
    assertShareOpenCurrent(viewer, options);
    await viewer.whenSceneReady?.();
    assertShareOpenCurrent(viewer, options);
    if (viewer.placements) receive.settleSharePackageSession(viewer as PackageViewer);
  } catch (e) {
    // A6: a failed or superseded boot keeps nothing of the package alive.
    receive.endSharePackageSession();
    throw e;
  }
  viewer.currentModelUrl = url;
  setSharedGlb(
    applyResolvedShareInfo(buildSharedGlbInfo({
      url: payload.finalUrl, userData: pkg.shareUserData, embeddedOrigins: pkg.origins, ...(encrypted ? { encrypted: true } : {}),
    }), resolved),
    payload,
  );
}

function shareOpenSuperseded(viewer: ShareBootViewer, options?: ShareBootOptions): boolean {
  return options?.openContext !== undefined && viewer.documentOpenId !== undefined
    && options.openContext.openId !== viewer.documentOpenId;
}

function assertShareOpenCurrent(viewer: ShareBootViewer, options?: ShareBootOptions): void {
  if (options?.fetch?.signal?.aborted || shareOpenSuperseded(viewer, options)) throw new Error('The share open was superseded');
}

/** Inspect bytes before Three.js or a catalog resolver can fetch dependencies. */
function assertSelfContainedShare(bytes: ArrayBuffer) {
  const { json } = parseGlbChunks(bytes);
  // A partial V1 marker must never fall back to single-file script consent.
  const asset = json.asset as { generator?: unknown; extras?: { realvirtual?: { shareBundle?: unknown } } } | undefined;
  if (asset?.generator === SHARE_BUNDLE_GENERATOR || asset?.extras?.realvirtual?.shareBundle !== undefined) {
    throw new ShareFetchError('external-reference', 'This shared package is damaged or incomplete and was not opened.');
  }
  const refuse = () => {
    const message = 'This shared model requires external files and cannot be opened. Share a model with all assets embedded.';
    reportProblem({
      id: SHARE_EXTERNAL_REFERENCE_CODE,
      code: SHARE_EXTERNAL_REFERENCE_CODE,
      severity: 'error',
      title: 'Shared model contains external references',
      detail: message,
    });
    throw new ShareFetchError('external-reference', message);
  };
  for (const node of Array.isArray(json.nodes) ? json.nodes : []) {
    // Reuse the runtime's own acceptance/embedded rules for AssetReference.
    const source = { userData: node?.extras ?? {} } as Object3D;
    const ref = getAssetReference(source);
    // Runtime placement marks must not be smuggled in through authored extras.
    if ((ref && !ref.embedded) || getDeferredPlacement(source)) refuse();
  }
  // Core glTF and extension URI fields are all checked, including resources
  // attached to an inactive scene. Use an iterative walk for deeply nested data.
  const pending: unknown[] = [json];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'uri' && typeof child === 'string' && !/^data:/i.test(child)) refuse();
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  // Reuse the audited JSON before loadModel; the lock must precede start layouts.
  return parseShareMeta(defaultSceneExtras(json))?.mode;
}

/** `https://h/p/name.rve.glb?sig…` → `https://h/p/name.glb` (plan-560 follow-up). */
function encryptedIdentityUrl(finalUrl: string): string {
  const bare = finalUrl.split(/[?#]/)[0] ?? finalUrl;
  return bare.replace(/\.rve(\.glb)$/i, '$1');
}

function originOf(url: string): { sourceOrigin?: string } {
  const host = originHostOf(url);
  return host ? { sourceOrigin: host } : {};
}

/**
 * Best-effort read of flatten provenance off the loaded scene.
 *
 * A flat export records where each embedded subtree came from; showing that on
 * the card answers "what am I actually looking at" for an assembly whose parts
 * came from three different places. Absent on a normal export, which is why
 * every step here is optional and nothing here throws.
 */
function readEmbeddedOrigins(userData: unknown): readonly EmbeddedOrigin[] {
  if (!userData || typeof userData !== 'object') return [];
  const raw = (userData as Record<string, unknown>).rv_embedded_origins;
  if (!Array.isArray(raw)) return [];
  return raw.filter((o): o is EmbeddedOrigin =>
    !!o && typeof o === 'object'
    && typeof (o as EmbeddedOrigin).assetId === 'string'
    && typeof (o as EmbeddedOrigin).sha256 === 'string');
}
