// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Load cached CAD GLB bytes or rebuild and weld them with the recorded converter. */

import type { CADLinkExtras, CadImportOrigin } from '../editor/rv-asset-ops';
import { cadFormatOfName, getCadProvider, type CadRetessellateContext } from '../editor/rv-cad-provider';
import { getCadGlb, putCadGlb, type CadConverter } from './rv-cad-glb-cache';
import { weldImportedGlb } from './rv-glb-weld';

/**
 * B-Rep CAD source extensions whose conversion depends on the chosen up axis (plan-2636 F1, R4).
 * A fixed literal list — no lookup of registered providers — so public and internal builds
 * derive the same cache key from the same stored CADLink. Lives here, not in the eager
 * `rv-cad-glb-cache`, because only the (lazy) import and rebuild paths need it.
 */
const CAD_UP_AXIS_EXTENSIONS: ReadonlySet<string> = new Set([
  'step', 'stp', 'igs', 'iges', 'sldprt', 'sldasm', 'x_t', 'x_b', 'xmt_txt', 'xmt_bin', 'prt', 'ipt', 'iam',
]);

/**
 * True when a CAD import's cache entry must carry the `.yup` token (plan-2636 F1, D2): a
 * converted B-Rep CAD file (extension in {@link CAD_UP_AXIS_EXTENSIONS}, an NX `.prt.<n>`
 * revision included) imported as Y-up (`ZIsUpVector === false`). Z-up, GLB passthroughs,
 * live CAD bodies (SolidCraft, SOLIDWORKS), parametric variants and primitives keep their
 * key. Depends on the stored CADLink only.
 */
export function cadCacheYUp(cadlink: { File?: string; ZIsUpVector?: boolean; Converter?: CadConverter } | null | undefined): boolean {
  if (!cadlink || cadlink.ZIsUpVector !== false) return false;
  const c = cadlink.Converter;
  if (c === 'solidcraft' || c === 'solidworks' || c === 'parametric' || c === 'primitive') return false;
  const ext = /\.([a-z0-9_]+)(?:\.\d+)?$/i.exec(cadlink.File ?? '')?.[1]?.toLowerCase();
  return !!ext && CAD_UP_AXIS_EXTENSIONS.has(ext);
}

/**
 * Neither the GLB cache nor the CAD provider could produce the geometry an
 * `importCad` op references — the caches were evicted (or this is a public build
 * opening a draft whose GLB cache is gone). Recoverable: the user re-picks the
 * source file. Distinguished from generic executor failures so that replay can
 * surface it rather than swallow it.
 */
export class CadGeometryUnavailableError extends Error {
  /**
   * `reason` is the user-facing cause when the CAD provider REFUSED to rebuild the geometry
   * (plan-561: e.g. "This model was converted with realvirtual CONNECT — start CONNECT …"),
   * as opposed to simply having no source bytes. Surfaced per file by the re-import prompt.
   */
  constructor(readonly cadlink: CADLinkExtras, readonly reason?: string) {
    super(
      `CAD geometry for ${cadlink.File} (${cadlink.Sha256.slice(0, 8)}…) is not available — re-import the file` +
      (reason ? ` (${reason})` : ''),
    );
    this.name = 'CadGeometryUnavailableError';
  }
}

/** Resolve replay bytes while tracking whether they came from the op's own cache key. */
export async function loadOrRebuildCadGlb(
  cadlink: CADLinkExtras,
  context: CadRetessellateContext,
  origin?: CadImportOrigin,
): Promise<{ bytes: ArrayBuffer; keyedBytes: boolean }> {
  let keyedBytes = true;
  // plan-561: the converter is part of the key — a CONNECT import and a browser
  // import of the same file are different trees and never share an entry.
  // plan-783: closed-welded bytes live under their own `.closed<n>` token.
  const closedVersion = cadlink.CloseMeshes ?? 0;
  // plan-2636: a Y-up CAD source lives under its own `.yup` token.
  const yUp = cadCacheYUp(cadlink);
  let bytes = await getCadGlb(cadlink.Sha256, cadlink.Quality, cadlink.Converter, closedVersion, yUp);
  if (!bytes) {
    // Cache evicted. A provider that kept the ORIGINAL CAD bytes can rebuild
    // them; the public build cannot. This function owns caching the final bytes
    // (plan-2636 R2: the provider never writes the cache itself).
    try {
      bytes = (await getCadProvider(cadFormatOfName(cadlink.File))?.retessellate?.(cadlink, context, origin)) ?? null;
    } catch (e) {
      // The provider REFUSED (plan-561: e.g. the recorded converter is CONNECT and no
      // gateway is reachable — it never silently switches converters). Recoverable like
      // a plain miss: record the cause, the rest of the draft keeps replaying.
      throw new CadGeometryUnavailableError(cadlink, e instanceof Error ? e.message : String(e));
    }
    // A rebuilt GLB is a fresh conversion and gets the same weld as an import.
    // Cached bytes are NOT welded here: they replay exactly as they were stored.
    // plan-783: this executor owns the closed weld of a rebuild. Bytes of another
    // algorithm version (or the lossless fallback) would shift every later
    // triangle-addressed op, so they are refused — never cached under `.closed<n>`.
    if (bytes && closedVersion > 0) {
      const { closeWeldGlb } = await import('../import/rv-mesh-weld-client');
      const closed = await closeWeldGlb(bytes, cadlink.File);
      if (closed.closedVersion !== closedVersion) {
        throw new CadGeometryUnavailableError(cadlink,
          `the closed-mesh weld v${closedVersion} it was imported with is not available`);
      }
      bytes = closed.glb;
      await putCadGlb(cadlink.Sha256, cadlink.Quality, bytes, cadlink.Converter, closedVersion, yUp);
    } else if (bytes) {
      bytes = weldImportedGlb(bytes, cadlink.File);
      // Cache the SAME final bytes that replay parses, regardless of which
      // provider rebuilt them. A raw provider result must not bypass the weld
      // on the next replay.
      await putCadGlb(cadlink.Sha256, cadlink.Quality, bytes, cadlink.Converter, undefined, yUp);
    }
    keyedBytes = false;
  }
  if (!bytes) throw new CadGeometryUnavailableError(cadlink);
  return { bytes, keyedBytes };
}
