// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The "Open in editor" entry of the projects dashboard (plan-2401 Phase 2): WHEN a
 * document row shows it and WHEN it is disabled. The host only renders. Availability
 * belongs entirely to the command `document.openInEditor`; this rule only decides
 * whether the row is a candidate (a GLB document of the open project) and passes the
 * command's refusal on verbatim as the reason.
 */

/** The menu item's rule: `true`, or the reason it is disabled (its tooltip). */
export type OpenInEditorState = (documentId: string) => true | { reason: string };

export interface OpenInEditorItem {
  key: 'open-in-editor';
  label: 'Open in editor';
  documentId: string;
  disabled?: boolean;
  reason?: string;
}

export function isGlbDocumentPath(path: string | null | undefined): boolean {
  return typeof path === 'string' && /\.glb$/i.test(path.trim());
}

/** The item for one document row, or null when the row is no candidate. */
export function openInEditorItem(
  doc: { id?: string | null; path?: string | null } | null | undefined,
  project: { id: string } | null | undefined,
  state: OpenInEditorState,
  options: { isRefFile?: boolean; isInert?: boolean } = {},
): OpenInEditorItem | null {
  if (!project || !doc?.id || !isGlbDocumentPath(doc.path) || options.isRefFile || options.isInert) return null;
  const enabled = state(doc.id);
  return {
    key: 'open-in-editor', label: 'Open in editor', documentId: doc.id,
    ...(enabled === true ? {} : { disabled: true, reason: enabled.reason }),
  };
}
