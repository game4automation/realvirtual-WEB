// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The BUNDLED rows of the Projects list and where a click on a row goes
 * (plan-2331 B4) — pure, so a test reaches the same rules the dashboard host
 * runs (the host itself cannot be mounted in a test).
 *
 * Every member of the bundled registry is one row: same hint (`bundled` → the
 * BUNDLED section and badge), same menu, same click path as the demo. A click
 * opens the project in the app through the registry (`openBundledProject`) —
 * no reload and no `?projectUrl=` navigation.
 */

import { DEMO_PROJECT_NAME } from '../../project/backends/bundled-backend';
import type { RecentBackend } from '../../project/rv-project-recents';
import { WORKSPACE_DEFAULT_PROJECT_ID } from '../../project/rv-workspace-default';
import type { LinkedRowState, ProjectListRow } from './ProjectsList';
import type { ConnectProjectFolderRow } from '../../project/connect/connect-folder-types';

/** The slice of a registry entry the rows need. */
export interface BundledRowSource {
  projectId: string;
  name: string;
  isDemo: boolean;
  kind?: string;
}

/** Caption of the demo row (unchanged) and of every further bundled project. */
export const DEMO_ROW_CAPTION = 'realvirtual demo scenes & library';
export const BUNDLED_ROW_CAPTION = 'Bundled demo project';

/** One BUNDLED row per registry member, the demo first, in registry order. */
export function bundledProjectRows(members: readonly BundledRowSource[]): ProjectListRow[] {
  return members.map(m => ({
    id: m.projectId,
    name: m.isDemo ? DEMO_PROJECT_NAME : m.name,
    caption: m.isDemo ? DEMO_ROW_CAPTION : BUNDLED_ROW_CAPTION,
    hint: 'bundled' as const,
    kind: m.kind,
  }));
}

/**
 * The backend a click on row `id` opens. A LINKED folder with the same id
 * stays the folder (the linked copy is the writable one, B11). Otherwise the
 * browser project opens as `browser`, a registry member as `bundled`, and
 * everything else as a folder.
 */
export function rowOpenBackend(
  id: string,
  { isLinked, members }: { isLinked: boolean; members: readonly BundledRowSource[] },
): RecentBackend {
  if (isLinked) return 'folder';
  if (id === WORKSPACE_DEFAULT_PROJECT_ID) return 'browser';
  return members.some(m => m.projectId === id) ? 'bundled' : 'folder';
}

// ─── CONNECT rows (plan-2394 Phase 4, §2.7, E8) ─────────────────────────

/** Row ids of CONNECT links carry this prefix: two links may share a project id. */
export const CONNECT_ROW_PREFIX = 'connect:';

/** The hint line under a CONNECT row whose folder has a `connect/` directory (F9, E13). */
export const CONNECT_CONFIG_NOT_LOADED = 'CONNECT configuration of this project is not loaded';

/** The link id of a CONNECT row id, or null for every other row. */
export function connectFolderIdOfRow(rowId: string): string | null {
  return rowId.startsWith(CONNECT_ROW_PREFIX) ? rowId.slice(CONNECT_ROW_PREFIX.length) : null;
}

/** What the CONNECT list source answered, as the rows need it. */
export interface ConnectRowsInput {
  /** `offline`: CONNECT did not answer; `rows` are the last ones it listed. */
  status: 'available' | 'offline' | 'unavailable';
  rows: readonly ConnectProjectFolderRow[];
}

/**
 * Same project id, preferred transport: only a currently ready CONNECT row wins — and only when it
 * is the ONLY ready link with that id. Two folders can carry one project id (git worktrees, a copied
 * folder); a caller that knows only the project id gets null instead of the first copy (6.10.1,
 * Thomas 2026-12-02), and opens its own browser folder or asks the user.
 */
export function readyConnectFolderId(connect: ConnectRowsInput, projectId: string): string | null {
  if (connect.status !== 'available') return null;
  const ready = connect.rows.filter(r => r.projectId === projectId && r.state === 'ready');
  return ready.length === 1 ? ready[0].id : null;
}

/** Keep browser probe results for fallback, but show the preferred source's openability. */
export function projectStatesWithConnect(
  browserStates: ReadonlyMap<string, LinkedRowState>,
  connect: ConnectRowsInput,
): Map<string, LinkedRowState> {
  const states = new Map(browserStates);
  if (connect.status === 'available') {
    for (const row of connect.rows) {
      if (readyConnectFolderId(connect, row.projectId) !== null) states.set(row.projectId, 'ready');
    }
  }
  return states;
}

/** How many CONNECT links carry each project id. */
function linksPerProjectId(rows: readonly ConnectProjectFolderRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
  return counts;
}

/**
 * The secondary line of a CONNECT row: the folder path when CONNECT reports one (1.12.3+);
 * otherwise the folder name, with a short key of the folder's path hash when another link carries
 * the same project id, so two same-named copies never look identical.
 */
function connectCaption(row: ConnectProjectFolderRow, shared: boolean): string {
  if (row.path) return row.path;
  if (!shared) return row.folderName;
  const key = row.canonicalPathKey ? row.canonicalPathKey.slice(0, 8) : row.id;
  return row.folderName ? `${row.folderName} · ${key}` : key;
}

/**
 * The Projects list with CONNECT's links merged in (E8). Precedence bundled > CONNECT > browser
 * folder:
 *
 * - a CONNECT link whose project id is a bundled project is not listed (bundled wins);
 * - every CONNECT link is its own row: CONNECT keys links by folder path, and in this LIST a link
 *   is identified by its folder, not by the project id (6.10.1, Thomas 2026-12-02; replaces the
 *   2026-11-26 rule "one row per project id"). Two worktrees of one project are two rows;
 * - a browser-linked row with the project id of the ONE READY CONNECT link of that id is not
 *   listed — the same project is shown once, the CONNECT row wins. It is not removed from storage,
 *   and it comes back when the CONNECT row is offline, missing or unapproved, or CONNECT is gone
 *   (nothing is migrated or deleted). With several ready links of that id the browser row stays:
 *   which copy it is cannot be told, so nothing is guessed;
 * - CONNECT rows have no Rename, Delete or Remove: CONNECT owns the link (E1, 2.7), and deleting a
 *   project through CONNECT is not offered (documents-projects 5).
 */
export function projectRowsWithConnect(
  bundledRows: readonly ProjectListRow[],
  linkedRows: readonly ProjectListRow[],
  connect: ConnectRowsInput,
  browserMetadata: readonly Pick<ProjectListRow, 'id' | 'name' | 'caption' | 'kind'>[] = linkedRows,
): ProjectListRow[] {
  if (connect.status === 'unavailable') return [...bundledRows, ...linkedRows];
  const bundledIds = new Set(bundledRows.map(r => r.id));
  const offline = connect.status === 'offline';
  const connectRows: ProjectListRow[] = [];
  const shadowed = new Set<string>();
  const perId = linksPerProjectId(connect.rows);
  for (const row of connect.rows) {
    if (bundledIds.has(row.projectId)) continue;
    const shared = (perId.get(row.projectId) ?? 0) > 1;
    const state: LinkedRowState = offline ? 'offline' : row.state;
    if (state === 'ready' && readyConnectFolderId(connect, row.projectId) === row.id) shadowed.add(row.projectId);
    // The browser row's name and caption describe ONE folder; with several links of this id it is
    // unknown which, so a shared id shows CONNECT's own name and caption.
    const browser = shared ? undefined
      : browserMetadata.find(r => r.id === row.projectId) ?? linkedRows.find(r => r.id === row.projectId);
    const caption = connectCaption(row, shared);
    connectRows.push({
      id: `${CONNECT_ROW_PREFIX}${row.id}`,
      name: state === 'ready' ? browser?.name ?? row.name : row.name,
      caption: row.path ? caption : state === 'ready' ? browser?.caption ?? caption : caption,
      hint: 'connect',
      kind: row.kind === undefined ? browser?.kind : row.kind ?? undefined,
      state,
      note: row.hasConnectConfig ? CONNECT_CONFIG_NOT_LOADED : null,
      projectId: row.projectId,
      canManage: false,
      canUnlink: false,
    });
  }
  return [...bundledRows, ...connectRows, ...linkedRows.filter(r => !shadowed.has(r.id))];
}
