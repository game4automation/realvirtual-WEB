// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Build a share package for the open document (plan-2810 P1, author side).
 *
 * Binds the pure collector (`rv-share-bundle-collect.ts`) to the viewer: the
 * instancer's `sourceOf` (the loader's resolver), saved bytes through the source's
 * own transport, licence, attribution and expected hash from the library catalog
 * that resolved the part. Findings (missing / ambiguous / unlicensed / changed
 * part) belong to the Problems window (ui-surfaces N1): producer code
 * `share-package`, stable ids, cleared by the next successful build and on a
 * document change; the dialog shows only the refusal and points there (N4).
 * Transport and size failures are dialog errors, never Problems entries.
 *
 * A build is bound to the document open it started in (A13): a document change
 * aborts it (also the running reads), and nothing of it — bytes, Problems entries,
 * progress — is published for another document.
 *
 * Lazy: only the share dialog imports it, and only behind `share.placements`.
 */
import type { ShareInput } from './rv-share-blob';
import type { RVViewer } from '../rv-viewer';
import type { PlacementSource } from '../engine/rv-placement-instancer';
import { getLibrarySource } from '../library/library-source-registry';
import { clearProblemsOfCode, reportProblem } from '../hmi/problems-store';
import { collectShareBundle, type ShareRootIdentity } from './rv-share-bundle-collect';
import { ShareBundleError, SHARE_BUNDLE_GENERATOR, writeShareBundle, type ShareBundleDocument } from './rv-share-bundle';
import { envelopeSizeFor } from './rv-share-encrypt';
import { ShareBudgetError } from './rv-share-encrypted-flow';

export const SHARE_PACKAGE_PROBLEM_CODE = 'share-package';

/** What the dialog shows of a built package (never the bytes). */
export interface SharePackageSummary {
  files: number;
  documents: number;
  placements: number;
  /** Placed documents (root excluded) with origin and licence — the info line and card. */
  parts: { name: string; origin: ShareBundleDocument['origin']; license?: string }[];
}

export interface BuildSharePackageOptions {
  signal?: AbortSignal;
  onProgress?(documents: number): void;
  /** Envelope budget of the share service (`shareSizeBudget`); exceeded → {@link ShareBudgetError}, no Problems entry. */
  budget?: number;
  allowOpen?: boolean;
  asParts?: boolean;
  /** Identity of the saved main document (A12). */
  rootIdentity?: ShareRootIdentity;
}

/** The one document-change listener of the producer, bound to the viewer it watches (B09). */
let clearOnSwitch: { viewer: RVViewer; off: () => void } | null = null;

/** Drop the producer's findings when the open document changes (N1: cleared by its producer). */
function clearPackageProblemsOnDocumentChange(viewer: RVViewer): void {
  if (clearOnSwitch?.viewer === viewer) return;
  clearOnSwitch?.off();
  const off = viewer.on('model-cleared', () => { clearProblemsOfCode(SHARE_PACKAGE_PROBLEM_CODE); off?.(); clearOnSwitch = null; });
  clearOnSwitch = { viewer, off: () => off?.() };
}

async function readSource(source: PlacementSource, signal?: AbortSignal): Promise<{ bytes: Uint8Array; url: string }> {
  const fetchBytes = async (url: string): Promise<Uint8Array> => {
    const response = await fetch(url, signal ? { signal } : undefined);
    if (!response.ok) throw new Error(`A placed document could not be read (${response.status}).`);
    return new Uint8Array(await response.arrayBuffer());
  };
  if (!source.resolve) return { bytes: await fetchBytes(source.key), url: source.key };
  const resolved = await source.resolve();
  try {
    if (resolved.bytes) return { bytes: new Uint8Array(resolved.bytes()), url: resolved.url };
    return { bytes: await fetchBytes(resolved.url), url: resolved.url };
  } finally { resolved.revokeUrl?.(); }
}

const abortError = (): DOMException => new DOMException('Sharing was cancelled.', 'AbortError');

type BuiltPackage<T> = { bytes: T; summary: SharePackageSummary };

/**
 * Collect and write the package of the saved main document `rootBytes`. Returns the
 * container (one contiguous buffer in P1; P3 streams the parts) or throws: a
 * {@link ShareBundleError} after filing it in Problems, a {@link ShareBudgetError}
 * when the package exceeds `budget`, an `AbortError` when the open changed or the
 * caller aborted.
 */
export function buildSharePackage(viewer: RVViewer, rootBytes: ArrayBuffer, name: string, opts?: BuildSharePackageOptions & { asParts?: false }): Promise<BuiltPackage<ArrayBuffer>>;
export function buildSharePackage(viewer: RVViewer, rootBytes: ArrayBuffer, name: string, opts?: BuildSharePackageOptions): Promise<BuiltPackage<ShareInput>>;
export async function buildSharePackage(viewer: RVViewer, rootBytes: ArrayBuffer, name: string, opts: BuildSharePackageOptions = {}): Promise<BuiltPackage<ShareInput>> {
  // A13: bound to the open it starts in; a document change aborts it, reads included.
  const openId = viewer.documentOpenId, modelRoot = viewer.currentModelRoot;
  const current = (): boolean => viewer.documentOpenId === openId && viewer.currentModelRoot === modelRoot && !opts.signal?.aborted;
  const abort = new AbortController();
  const onAbort = (): void => abort.abort();
  opts.signal?.addEventListener('abort', onAbort);
  const offCleared = viewer.on('model-cleared', onAbort);
  clearPackageProblemsOnDocumentChange(viewer);
  const budget = opts.budget;
  // Before the choice is made, refuse only if even the smallest transport cannot fit.
  const uploadSize = opts.allowOpen ? (n: number) => n : envelopeSizeFor;
  try {
    const collected = await collectShareBundle({
      rootBytes: new Uint8Array(rootBytes), rootName: name, rootScope: viewer.currentModelScope, rootUrl: viewer.currentModelUrl ?? '',
      ...(opts.rootIdentity ? { rootIdentity: opts.rootIdentity } : {}),
    }, {
      sourceOf: (ref, scope) => { if (!current()) throw abortError(); return viewer.placements.sourceOf(ref, scope); },
      read: readSource,
      libraryEntry: (providerId, sourceId, assetId) => {
        const source = getLibrarySource(providerId, sourceId);
        let entry = null;
        try { entry = source?.getEntry(assetId) ?? null; } catch { entry = null; }
        if (!entry) return null;
        const a = entry.attribution;
        return {
          name: entry.name,
          ...(entry.license ? { license: entry.license } : {}),
          ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
          ...(a ? { attribution: { ...(a.vendor ? { vendor: a.vendor } : {}), ...(a.sourceUrl ? { sourceUrl: a.sourceUrl } : {}), ...(a.licenseUrl ? { licenseUrl: a.licenseUrl } : {}) } } : {}),
        };
      },
      signal: abort.signal,
      onProgress: n => { if (current()) opts.onProgress?.(n); },
      // A14: the plaintext can never be larger than its envelope — stop as soon as it surely exceeds the budget.
      ...(budget !== undefined ? { maxBytes: budget, tooLarge: (n: number) => new ShareBudgetError(uploadSize(n), budget, opts.allowOpen) } : {}),
    });
    if (!current()) throw abortError();
    const written = await writeShareBundle({
      root: collected.root, shareMeta: { generator: SHARE_BUNDLE_GENERATOR, ...(name ? { name } : {}) },
      documents: collected.documents, resolve: collected.resolve, placements: collected.placements,
    });
    if (!current()) throw abortError();
    // A14: check the exact wire size before materializing the container.
    if (budget !== undefined && uploadSize(written.byteLength) > budget) throw new ShareBudgetError(uploadSize(written.byteLength), budget, opts.allowOpen);
    let bytes: ShareInput;
    if (opts.asParts) {
      // The writer returns the GLB header and JSON first, followed by BIN header and file views.
      bytes = {
        json: written.json,
        tail: new Blob(written.parts.slice(2) as BlobPart[]),
        byteLength: written.byteLength,
      };
    } else {
      const out = new Uint8Array(written.byteLength);
      let at = 0;
      for (const part of written.parts) { out.set(part, at); at += part.byteLength; }
      bytes = out.buffer;
    }
    clearProblemsOfCode(SHARE_PACKAGE_PROBLEM_CODE);
    const m = written.manifest;
    return {
      bytes,
      summary: {
        files: m.files.length, documents: m.documents.length, placements: m.placements,
        parts: m.documents.filter(d => d.id !== m.root).map(d => ({ name: d.name, origin: d.origin, ...(d.license ? { license: d.license.id } : {}) })),
      },
    };
  } catch (e) {
    if (!current()) throw abortError(); // A13: nothing is reported for another document
    if (e instanceof ShareBundleError) {
      const subject = e.detail.asset ?? e.detail.node ?? 'model';
      reportProblem({
        id: `${SHARE_PACKAGE_PROBLEM_CODE}:${e.detail.code}:${subject}`,
        code: SHARE_PACKAGE_PROBLEM_CODE,
        severity: 'error',
        title: 'The model cannot be shared',
        detail: e.message,
      });
    }
    throw e;
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    offCleared?.();
  }
}
