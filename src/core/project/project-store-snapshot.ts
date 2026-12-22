// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Small pure helpers of the project store, kept out of it for the file-size ratchet. */
import type { ProjectSnapshot } from './project-store';
import type { TieredDocumentEntry } from './rv-project-tiers';
import { readLinkedProjects } from './rv-project-linked';

/**
 * Best-effort display name for a project id (plan-373).
 *
 * The ownership marker stores ids, not names — names change, ids do not. The
 * recents list is the one place that already maps the two, so it is consulted
 * for the prompt text. A project that was never opened on this machine has no
 * row there; the caller then shows the raw id, which is still more than the
 * dialog said before.
 */
export function projectNameOf(projectId: string): string | undefined {
  if (!projectId) return undefined;
  const hit = readLinkedProjects().find(e => e.id === projectId);
  const name = hit?.name?.trim();
  return name ? name : undefined;
}

/**
 * The one empty array every snapshot without a project shares.
 *
 * A fresh instance per publish is a fresh identity, and a fresh identity is a
 * change signal `useSyncExternalStore` never stops reacting to.
 */
export const NO_DOCUMENTS: TieredDocumentEntry[] = [];

export function emptySnapshot(): ProjectSnapshot {
  return {
    project: null,
    folderName: null,
    writable: false,
    diskError: null,
    diskPending: false,
    warnings: [],
    backendKind: null,
    documents: NO_DOCUMENTS,
    restoreFailure: null,
  };
}
