// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * metadata-link-resolver — where a RuntimeMetadata `<link url="…">` goes.
 *
 * Three answers, decided ONCE when the tooltip renders (so the click itself
 * stays synchronous — popup blockers swallow a `window.open` that follows an
 * `await`):
 *
 *   - **web**: an absolute `http(s)` URL → a new tab, unchanged.
 *   - **project**: a relative path that names a file of the OPEN project
 *     (`Kroenert Files/…/manual.pdf`) → the project backend hands out an object
 *     URL for it; a PDF opens in the built-in viewer, anything else in a new
 *     tab. This is the 3D-HMI case: a machine's manuals live next to the model,
 *     in the project folder, exactly like a `docs/` tree with `docs-index.json`
 *     — only addressed directly from the metadata instead of by part number.
 *   - **doc**: everything else → the realvirtual documentation site, the
 *     legacy meaning of a relative link in Unity demo content. A project that
 *     does not hold the file falls back here too, so an authored doc slug keeps
 *     working with a project open.
 */

import { togglePdfDocument } from '../pdf-viewer-store';
import type { RVViewer } from '../../rv-viewer';
import { handOverResolvedLink, openPlainResolvedLink, type MetadataLinkTarget } from '../../engine/rv-link-target';

export { DOC_BASE_URL, isAbsoluteHttpUrl, resolveMetadataLink, releaseResolvedLink } from '../../engine/rv-link-target';
export type { LinkFileSource, MetadataLinkTarget } from '../../engine/rv-link-target';

/**
 * Synchronous user-gesture path. Returns true when the PDF viewer took ownership.
 * A view of `ui.panel.toggle {panelId:'pdf-viewer'}` like every document link
 * (plan-2578 W3, commands-mcp 2): the target is the document's stable identity —
 * its project path, not the per-resolve object URL — and the object URL travels
 * with it; the viewer's implementation owns it from here (revoked on close, or
 * when this toggle does not open it).
 */
export function openResolvedLink(target: MetadataLinkTarget, title = '', viewer?: RVViewer): boolean {
  if (target.kind === 'project' && target.isPdf) {
    return handOverResolvedLink(target, () => {
      togglePdfDocument(title, { type: 'url', url: target.url }, { ownsUrl: true, document: target.path ?? target.url }, viewer);
    });
  }
  return openPlainResolvedLink(target);
}
