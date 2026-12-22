// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-import-asset — the EDITOR import sink.
 *
 * Editor mode always edits ONE library object (untitled until saved). It has no
 * scene, so "Open as new scene" is meaningless there and an import is always an
 * ADDITION to the editor's current document: an undoable `importCad` op.
 *
 * Every provider already resolved to GLB bytes, so this sink only has to make
 * sure each item carries a `CADLinkExtras` — the provenance record that keys the
 * content-addressed GLB cache and powers "Re-import…". Providers that convert a
 * source (STEP, USD) supply it; a plain `.glb` file or a catalog entry does not,
 * so one is synthesized from the bytes themselves. `Quality: 'glb'` marks the
 * "conversion" as the identity.
 */

import { needsTermsForAction, requireTermsForAction } from '../hmi/usage-gate';
import type { AssetDocument } from '../editor/rv-asset-document';
import type { CADLinkExtras } from '../editor/rv-asset-ops';
import type { ImportResultItem } from './rv-import-provider';
import { sha256Hex } from './rv-cad-glb-cache';
import { byteOriginOf, recordFetchedBytes, UNKNOWN_BYTE_ORIGIN, type ByteOrigin } from '../engine/rv-script-trust';

/** One resolved item, flattened to the bytes + provenance the document needs. */
export interface AssetImportUnit {
  glb: ArrayBuffer;
  cadlink: CADLinkExtras;
  suggestedName: string;
  /** Where the bytes came from (plan-2429 import boundary). */
  origin: ByteOrigin;
}

/** Provenance for a source that needed no conversion (a GLB already). */
async function glbPassthroughCadlink(name: string, bytes: ArrayBuffer): Promise<CADLinkExtras> {
  return {
    File: name.toLowerCase().endsWith('.glb') ? name : `${name}.glb`,
    Sha256: await sha256Hex(bytes),
    Quality: 'glb', // identity conversion — nothing to re-tessellate
    ImportScaleFactor: 1,
    ZIsUpVector: false,
  };
}

/** Options of the editor import sink. */
export interface AssetImportOptions {
  signal?: AbortSignal;
  /**
   * Request the closed-mesh weld (plan-783) for exact B-Rep sources only: stamps `CloseMeshes` as
   * a request on every unit whose item declares `closedWeld` (plan-2629 D16) or whose source file
   * is .stp/.step; the document records the version actually applied. Every other source (GLB,
   * FBX, USD, JT, DXF …) gets the lossless weld.
   */
  closeMeshes?: boolean;
  /**
   * Origin of the `glb` items' bytes (plan-2429 import boundary): a file the user
   * chose or dropped states local input, a project read its backend's origin.
   * Absent = not local. A catalog download carries the origin its response recorded.
   */
  byteOrigin?: ByteOrigin;
}

/** True for a STEP source file name (.stp / .step, case-insensitive) — closed-weld input by name. */
export function isStepFileName(name: string | undefined | null): boolean {
  return /.(stp|step)$/i.test(name ?? '');
}

/** The request value: any `CloseMeshes > 0` means "weld with the current algorithm". */
const CLOSE_MESHES_REQUEST = 1;

/**
 * Flatten resolved import items into `{glb, cadlink, suggestedName}` units.
 *
 * Catalog entries (Asset Manager, Onshape) are downloaded here: in editor mode a
 * stable URL is not enough, because the asset must stay openable offline and the
 * op log addresses geometry by content hash, not by URL.
 */
export async function itemsToAssetImports(items: ImportResultItem[], opts?: AssetImportOptions): Promise<AssetImportUnit[]> {
  const units: AssetImportUnit[] = [];
  // plan-2629 D16: the item's own `closedWeld` capability OR the legacy STEP file-name rule.
  const stamp = (cadlink: CADLinkExtras, closedWeld?: boolean): CADLinkExtras =>
    (opts?.closeMeshes && (closedWeld || isStepFileName(cadlink.File)) ? { ...cadlink, CloseMeshes: CLOSE_MESHES_REQUEST } : cadlink);
  for (const item of items) {
    opts?.signal?.throwIfAborted();
    if (item.kind === 'glb') {
      units.push({
        glb: item.bytes,
        cadlink: stamp(item.cadlink ?? (await glbPassthroughCadlink(item.suggestedName, item.bytes)), item.closedWeld),
        suggestedName: item.suggestedName,
        origin: opts?.byteOrigin ?? UNKNOWN_BYTE_ORIGIN,
      });
      continue;
    }
    for (const entry of item.entries) {
      if (!entry.glbUrl) continue;
      const resp = await fetch(entry.glbUrl, { signal: opts?.signal });
      if (!resp.ok) throw new Error(`[import] Could not download "${entry.name}" (HTTP ${resp.status})`);
      // The response's own record (final URL; a redirect never counts as same-origin).
      const bytes = await resp.arrayBuffer();
      recordFetchedBytes(bytes, resp);
      units.push({
        glb: bytes,
        cadlink: stamp(await glbPassthroughCadlink(entry.name, bytes)),
        suggestedName: entry.name,
        origin: byteOriginOf(bytes),
      });
    }
  }
  return units;
}

/**
 * EDITOR import sink. Attaches every resolved item under the current asset root
 * as an undoable `importCad` op. Returns the created root paths.
 *
 * NEVER calls `loadModel`/`clearModel` — the asset base stays what it was.
 */
export async function importIntoAsset(
  doc: AssetDocument,
  items: ImportResultItem[],
  opts?: AssetImportOptions,
): Promise<string[]> {
  if (needsTermsForAction() && !await requireTermsForAction('Import CAD')) return [];
  const units = await itemsToAssetImports(items, opts);
  const paths: string[] = [];
  for (const unit of units) {
    paths.push(await doc.importCad({ glb: unit.glb, cadlink: unit.cadlink }, { name: unit.suggestedName, byteOrigin: unit.origin, beforeAttach: () => opts?.signal?.throwIfAborted() }));
  }
  return paths;
}
