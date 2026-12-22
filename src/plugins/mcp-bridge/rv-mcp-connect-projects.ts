// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-connect-projects — the CONNECT rows of `web_project_list` / `web_project_open`
 * (plan-2394 Phase 4, F5).
 *
 * Loaded on demand by the two tools. No new tool and no new write path (commands-mcp 4): linking a
 * folder is CONNECT's gateway tool `project_link`; the viewer only lists and opens what CONNECT
 * has linked. `slug` keeps meaning "the value web_project_open takes".
 */

import { canonicalNameOf } from '../../core/project/rv-project-types';
import { loadConnectProjectFolders } from '../../core/project/connect/connect-project-folders';
import type { ConnectProjectFolderRow } from '../../core/project/connect/connect-folder-types';

/** One CONNECT row as the MCP tools report it. */
export interface McpConnectProjectRow {
  slug: string;
  name: string;
  folderName: string;
  /** The project id (from the folder's project.json). */
  id: string;
  kind?: string | null;
  source: 'connect';
  /** The CONNECT link id (`lpf_…`); web_project_open accepts it too. */
  connectFolderId: string;
  state: ConnectProjectFolderRow['state'];
  /** The folder has a `connect/` directory whose configuration is not loaded (E13, F9). */
  connectConfigNotLoaded: boolean;
}

/** CONNECT's linked folders, or none when this page is not served by a CONNECT that has them. */
export async function connectProjectRowsForMcp(): Promise<McpConnectProjectRow[]> {
  const listed = await loadConnectProjectFolders();
  if (listed.status !== 'available') return [];
  return listed.rows.map((r) => ({
    slug: canonicalNameOf(r.name) || r.projectId,
    name: r.name,
    folderName: r.folderName,
    id: r.projectId,
    kind: r.kind,
    source: 'connect' as const,
    connectFolderId: r.id,
    state: r.state,
    connectConfigNotLoaded: r.hasConnectConfig,
  }));
}

/** Why a CONNECT row cannot be opened, as a sentence an agent can act on. */
export function connectStateMessage(state: ConnectProjectFolderRow['state']): string {
  switch (state) {
    case 'missing':
      return 'The linked folder no longer exists. Re-link it with the CONNECT gateway tool project_link.';
    case 'unapproved':
      return 'The approved root of this folder was removed in the CONNECT tray (Details > Project folders > Approved roots).';
    default:
      return 'The project folder is not available.';
  }
}
