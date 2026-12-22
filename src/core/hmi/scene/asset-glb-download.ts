// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { downloadAssetGlb, GlbDownloadError } from '../../editor/rv-asset-library-save';
import type { AssetDocument } from '../../editor/rv-asset-document';
import type { RVViewer } from '../../rv-viewer';
import { askSaveProblem } from './save-dialog-store';
import { isSessionOnly } from '../../rv-session-policy';

/**
 * Download the asset as a .glb and show the save problem dialog when the export
 * or hand-over fails (`GLB download failed: <message>`, no download offered).
 * The error is reported by this HMI-layer caller, not by `core/editor`, which
 * must not import the dialog store. A refusal (online library, document
 * busy before the export started) still rejects exactly as `downloadAssetGlb`
 * does. Resolves `false` when nothing was downloaded.
 */
export async function downloadAssetGlbOrAsk(viewer: RVViewer, doc: AssetDocument, name: string): Promise<boolean> {
  // plan-2852 P1b B: a session-only page has one way to hand out a file, `session.saveGlb` (it marks the state clean).
  if (isSessionOnly()) return false;
  try {
    return await downloadAssetGlb(viewer, doc, name);
  } catch (e) {
    if (!(e instanceof GlbDownloadError)) throw e;
    void askSaveProblem({ reason: `GLB download failed: ${e.message}`, canDownload: false });
    return false;
  }
}
