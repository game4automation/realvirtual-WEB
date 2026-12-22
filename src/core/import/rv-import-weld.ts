// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-import-weld — the ONE decision point for which weld a CAD import gets (plan-783).
 *
 * `cadlink.CloseMeshes` on the way IN is the request (> 0 = "close meshes with the current
 * algorithm"); on the way OUT it is the outcome: the algorithm version actually applied,
 * or 0 when the closed weld fell back to the lossless weld. An absent request stays absent
 * (legacy callers — parametric, SolidCraft, AML — keep bit-identical ops and bytes).
 *
 * The closed-weld client is loaded only when a weld is requested (`await import()`).
 */

import type { CADLinkExtras } from '../editor/rv-asset-ops';
import { weldImportedGlb } from './rv-glb-weld';

export interface WeldedCadImport {
  glb: ArrayBuffer;
  cadlink: CADLinkExtras;
}

/** True when a CADLink asks for (or records) a closed-mesh weld. */
export function closeMeshesRequested(cadlink: Pick<CADLinkExtras, 'CloseMeshes'> | undefined | null): boolean {
  const v = cadlink?.CloseMeshes;
  return typeof v === 'number' && v > 0;
}

/** Welds import bytes as the CADLink requests and stamps the actual outcome. */
export async function weldCadImport(glb: ArrayBuffer, cadlink: CADLinkExtras): Promise<WeldedCadImport> {
  if (!closeMeshesRequested(cadlink)) return { glb: weldImportedGlb(glb, cadlink.File), cadlink };
  const { closeWeldGlb } = await import('./rv-mesh-weld-client');
  const r = await closeWeldGlb(glb, cadlink.File);
  return { glb: r.glb, cadlink: { ...cadlink, CloseMeshes: r.closedVersion } };
}
