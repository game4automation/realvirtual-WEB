// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The receiver side of a share package (plan-2810 P1): check the container, build
 * the package context of ONE logical open and hand the main document to the
 * ordinary load with the exclusive reference source (plan-2812).
 *
 * The package context (SOL-3 #3) holds source, provenance, the receiver lock and
 * the validated code consent. It is bound to the open: `reloadModel` and the live
 * consent replay re-arm the same source in the same open (rv-viewer-model-load,
 * provenance and trust included), the export lock comes with the load itself
 * (`receiver.exportLocked`, provisional from the first byte, kept by every reload
 * of the open) and the code consent ends with the open, with any model edit or
 * hot reload of foreign code, or when the source is no longer the armed one. A
 * consent once revoked never comes back within the open (a reload does not
 * restore it).
 *
 * Trust matrix (D24, contract-plugins 5a amendment 3dfbd328): `share-main` covers the
 * code of every package document of this load after full validation: only the
 * WebComponent code texts read from the checked package bytes, only in the main
 * document and in placement instances of THIS source, never content outside the
 * package, a later load or an edited document. Live trust is decided separately by the boot.
 *
 * A4: every package open has a session, plaintext ones included. Once it is revoked
 * (an edit, a hot reload of foreign code) `contentCodeTrust.denies` answers true for
 * the package documents of the open, the main document included: the independent
 * `share-main` consent of the main document ends with it (contract-plugins 5a
 * amendment: "never ... a document edited afterwards").
 *
 * The session holds the viewer and the source WEAKLY: the plaintext package lives
 * only as long as the instancer keeps the source armed (A6).
 *
 * Lazy: reached only through the `?glb=` share boot.
 */
// A7: the base content-code policy assigns `contentCodeTrust.allows` when it is evaluated;
// importing it here guarantees it is installed BEFORE the package policy composes on it.
import '../engine/rv-content-code-trust';
import type { Object3D } from 'three';
import { contentCodeTrust } from '../engine/rv-script-trust';
import { modelEditEpoch } from '../engine/rv-model-edit-epoch';
import { ownExtrasOf, ownValue } from '../engine/rv-safe-keys';
import { inventoryGlbCode } from '../engine/rv-code-trust-inventory.mjs';
import { readGlbJson } from '../engine/rv-binary-resources';
import { unpackChildFamilies } from '../engine/rv-parametric-bundle';
import type { ExclusiveReferenceSource } from '../engine/rv-reference-source';
import type { EmbeddedOrigin } from '../engine/rv-glb-flatten';
import { settleReceiverRestrictions } from './rv-receiver-restrictions';
import { markPackageOrigins } from './rv-share-package-origins';
import { openShareBundle, sha256HexOf, shareBundleSource, ShareBundleError, type OpenedShareBundle, type ShareBundleManifest } from './rv-share-bundle';

/** Shown when a build without the gate receives a package (gate matrix 2.8). */
export const SHARE_PACKAGE_NOT_AVAILABLE = 'This shared model contains placed assets. Opening it is not available in this version of the viewer yet.';

export interface PackageViewer {
  readonly documentOpenId?: number;
  readonly currentModelRoot?: Object3D | null;
  readonly placements: {
    readonly referenceSource: ExclusiveReferenceSource | null;
    instanceOf?(root: Object3D): { readonly baked: { readonly assetId: string } } | null;
  };
  on?(event: 'model-cleared' | 'model-loaded', cb: () => void): () => void;
  whenSceneReady?(): Promise<void>;
}

export interface OpenedSharePackage {
  manifest: ShareBundleManifest;
  source: ExclusiveReferenceSource;
  /** What the info card lists: every placed document with origin and licence. */
  origins: EmbeddedOrigin[];
  /** Scene extras carrying the package's share stamp for the existing readers (`rv_share`). */
  shareUserData: Record<string, unknown>;
  /** WebComponent code texts of the checked package documents (the only code the consent covers). */
  codes: ReadonlySet<string>;
}

/** The WebComponent code texts inside the checked documents (the trusted-code intake's own inventory). */
function packageCodesOf(opened: OpenedShareBundle): Set<string> {
  const codes = new Set<string>();
  const readers = {
    readJson: readGlbJson,
    unpack: (buffer: Uint8Array, budget: { count: number; bytes: number }) => unpackChildFamilies(buffer, budget).map(child => child.bytes),
  };
  for (const bytes of new Set(opened.documentBytes.values())) {
    for (const { kind, code } of inventoryGlbCode(bytes, readers)) if (kind === 'WebComponent' && code) codes.add(code);
  }
  return codes;
}

/**
 * Check the container (2.3) and build its exclusive source. Throws {@link ShareBundleError}.
 * The source token is the digest of the WHOLE container (A15): two different packages
 * never share cache keys, scopes or identity urls; a reload of the open reuses the source.
 */
export async function openSharePackage(plain: ArrayBuffer): Promise<OpenedSharePackage> {
  const opened = await openShareBundle(plain);
  const token = await sha256HexOf(new Uint8Array(plain));
  const source = shareBundleSource(opened, token);
  const { manifest } = opened;
  // A18: marked as a package's list — the card shows the package list and its receiver note only for it.
  const origins: EmbeddedOrigin[] = markPackageOrigins(manifest.documents.filter(d => d.id !== manifest.root).map(d => ({
    assetId: d.name,
    sha256: d.file,
    url: `${d.name} — ${d.origin === 'library' ? `library · ${d.license?.id ?? ''}` : 'project asset'}`
      + (d.attribution?.vendor || d.attribution?.creator ? ` · ${d.attribution.vendor ?? d.attribution.creator}` : ''),
  })));
  const meta = manifest.shareMeta;
  const shareUserData = { rv_share: { v: 2, ...(meta.name ? { name: meta.name } : {}), ...(meta.mode ? { mode: meta.mode } : {}), ...(meta.level ? { level: meta.level } : {}), allowDownload: false } };
  return { manifest, source, origins, shareUserData, codes: packageCodesOf(opened) };
}

interface Session {
  viewer: WeakRef<PackageViewer>;
  source: WeakRef<ExclusiveReferenceSource>;
  openId: number | undefined;
  /** Edit snapshot of the settled scene; null while a load of the open runs. */
  epoch: number | null;
  /** Sticky for the open: an edit, a hot reload of foreign code or an expiry ended the consent. */
  revoked: boolean;
  codes: ReadonlySet<string>;
  off: (() => void)[];
}
let session: Session | null = null;
let installed = false;

/** The viewer while the session's source is the armed one of the same open. */
function bound(s: Session): PackageViewer | null {
  const v = s.viewer.deref(), src = s.source.deref();
  return v && src && v.placements.referenceSource === src && v.documentOpenId === s.openId ? v : null;
}

/** The consent holds while the package source is the armed one of the same open and nothing revoked it. */
function sessionLive(s: Session): PackageViewer | null {
  if (s.revoked) return null;
  const v = bound(s);
  if (!v) return null;
  if (s.epoch !== null && modelEditEpoch() !== s.epoch) { s.revoked = true; return null; }
  return v;
}

/** Package documents of the live open: the main root, or a placement instance of THIS source under it. */
function packageDocument(v: PackageViewer, s: Session, root: Object3D): boolean {
  const main = v.currentModelRoot;
  if (!main) return false;
  if (root === main) return true;
  const key = v.placements.instanceOf?.(root)?.baked.assetId;
  if (!key || !s.source.deref()?.scopeOfKey(key)) return false;
  for (let cur = root.parent; cur; cur = cur.parent) if (cur === main) return true;
  return false;
}

/** Content code consent for the package documents of the current open (5a amendment). */
function installPackageCodeConsent(): void {
  if (installed) return;
  installed = true;
  const previous = contentCodeTrust.allows;
  contentCodeTrust.allows = (root, includes, running = []) => {
    if (previous?.(root, includes, running)) return true;
    const s = session;
    const v = s && sessionLive(s);
    if (!s || !v || !packageDocument(v, s, root)) return false;
    // Only the validated texts: every active authored code and every running instance's code.
    let found = false, allowed = true;
    root.traverse(node => {
      if (!allowed || !includes(node)) return;
      const raw = ownValue(ownExtrasOf(node.userData), 'WebComponent');
      if (ownValue(raw, 'Active') === false) return;
      const code = ownValue(raw, 'Code');
      if (typeof code === 'string' && code) { found = true; allowed = s.codes.has(code); }
    });
    for (const inst of running) if (inst.ok && includes(inst.node)) {
      found = true;
      if (!s.codes.has(inst.meta.code)) return false;
    }
    return found && allowed;
  };
  const previousReload = contentCodeTrust.reload;
  contentCodeTrust.reload = (root, code, node) => {
    previousReload?.(root, code, node);
    // A4: replaced code that is not the package's own ends the consent at once (sticky).
    if (session && !session.codes.has(code)) session.revoked = true;
  };
  const previousDenies = contentCodeTrust.denies;
  // A4: a revoked open grants no code to its package documents, neither by the package nor by `share-main`.
  contentCodeTrust.denies = (root) => {
    if (previousDenies?.(root)) return true;
    const s = session;
    const v = s && bound(s);
    if (!s || !v) return false;
    sessionLive(s);
    return s.revoked && packageDocument(v, s, root);
  };
}

/** Drop the session and its listeners (a new open, a failed boot, a disposed viewer). */
export function endSharePackageSession(): void {
  const s = session;
  session = null;
  for (const off of s?.off ?? []) off();
  contentCodeTrust.revision++;
}

/**
 * Before the package's main document loads: after full validation (D24),
 * the package documents of THIS open get the share-main code consent. Every package
 * open (plaintext too) tracks the revocation that ends `share-main` for it (A4).
 */
export function beginSharePackageSession(viewer: PackageViewer, pkg: Pick<OpenedSharePackage, 'source' | 'codes'>, openId: number | undefined): void {
  endSharePackageSession();
  installPackageCodeConsent();
  const s: Session = { viewer: new WeakRef(viewer), source: new WeakRef(pkg.source), openId, epoch: null, revoked: false, codes: pkg.codes, off: [] };
  session = s;
  const offCleared = viewer.on?.('model-cleared', () => {
    if (session !== s) return;
    if (s.viewer.deref()?.documentOpenId !== s.openId) { endSharePackageSession(); return; }
    // A reload of the same open: an edit since the last settle revokes for good; then wait for the new scene.
    if (s.epoch !== null && modelEditEpoch() !== s.epoch) s.revoked = true;
    s.epoch = null;
  });
  const offLoaded = viewer.on?.('model-loaded', () => {
    if (session !== s) return;
    const now = bound(s);
    if (!now) { if (s.viewer.deref()?.documentOpenId !== s.openId) endSharePackageSession(); return; }
    void now.whenSceneReady?.().then(() => { if (session === s && !s.revoked && s.epoch === null && bound(s)) s.epoch = modelEditEpoch(); });
  });
  if (offCleared) s.off.push(offCleared);
  if (offLoaded) s.off.push(offLoaded);
  contentCodeTrust.revision++;
}

/**
 * The open's scene is complete: lock save / copy / export / re-share for this open
 * (F8, D10 — already provisional from the load's first byte via `receiver.exportLocked`;
 * this settle only adds) and take the edit snapshot that ends the code consent on the
 * first model edit.
 */
export function settleSharePackageSession(viewer: PackageViewer): void {
  const openId = viewer.documentOpenId;
  if (openId !== undefined) settleReceiverRestrictions(openId, { edit: false, export: true }, false);
  const s = session;
  if (s && s.viewer.deref() === viewer && s.openId === openId && !s.revoked && s.epoch === null) s.epoch = modelEditEpoch();
}

/** Is the package code consent of the current open live? (tests, diagnostics) */
export function sharePackageConsentLive(): boolean { return !!session && !!sessionLive(session); }

/** Test seam: drop the session (the consent hook itself stays installed and answers false). */
export function resetSharePackageSessionForTests(): void { endSharePackageSession(); }

export { ShareBundleError };
