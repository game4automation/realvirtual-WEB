// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import type { ActiveDocumentFileExport, ActiveDocumentView } from '../../editor/active-document-view';
import type { DocumentFileExportDialogProps } from './DocumentFileExportDialogs';

interface ExportDialogHost extends Pick<DocumentFileExportDialogProps, 'onClose' | 'onMessage' | 'download'> {
  isCurrent: () => boolean;
  loadDialogs: () => Promise<typeof import('./DocumentFileExportDialogs')>;
}

/** The card owns the surface and callbacks; all click-time preparation stays in this chunk. */
export async function openFileExportDialog(entry: ActiveDocumentFileExport, view: ActiveDocumentView, host: ExportDialogHost) {
  const presentation = await resolveFileExportPresentation(entry, host.isCurrent);
  if (!presentation || !host.isCurrent()) return null;
  const { exp, Dialog, modes } = presentation;
  if (Dialog) return createElement(Dialog, { exp, view, onClose: host.onClose });
  if (!modes.length) {
    host.onMessage(`${exp.label.replace(/…$/, '')} is not available for this document.`);
    return null;
  }
  const { DocumentFileExportDialog } = await host.loadDialogs();
  const { onClose, onMessage, download } = host;
  return host.isCurrent() ? createElement(DocumentFileExportDialog, { exp, modes, onClose, onMessage, download }) : null;
}

/** Choose presentation after activation, without probing modes of a custom dialog. */
export async function resolveFileExportPresentation(
  entry: ActiveDocumentFileExport,
  isCurrent: () => boolean = () => true,
) {
  const exp = entry.resolve ? await entry.resolve(isCurrent) : entry;
  if (!isCurrent()) return null;
  if (exp.present) {
    const Dialog = await exp.present();
    return isCurrent() ? { exp, Dialog, modes: [] } : null;
  }
  return { exp, Dialog: null, modes: exp.modes() };
}
