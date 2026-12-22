// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-tab-report.ts — plan-2400 Phase 3: what this tab tells CONNECT about itself in `viewer_status`
 * so `web_tab_list` and the Settings > AI row can name it.
 *
 * Display only. The write seat is reported as THIS TAB sees it; CONNECT shows it and never decides a write from it
 * (the seat is decided by `WriteSeatRegistry` on the `/ws` channel). Names are display names or ids, never paths
 * or contents, and every string is capped so a long document name cannot grow the frame.
 *
 * A leaf module on purpose: McpTab imports the types without pulling in the bridge plugin.
 */

import { getConnectWriteSeat } from '../../core/hmi/connect-write-seat';
import { getSceneStore } from '../../core/hmi/scene/scene-store-ref';
import type { RVViewer } from '../../core/rv-viewer';
import type { RVViewerPlugin } from '../../core/rv-plugin';

/** `mine` = this tab holds the CONNECT write seat; `elsewhere` = another session does; `none` = nobody does;
 *  `n/a` = this tab has no CONNECT write path (standalone). */
export type TabSeatState = 'mine' | 'elsewhere' | 'none' | 'n/a';

export interface TabReport {
  /** Display name of the open project; absent while none is open. */
  project?: string;
  /** Display name of the open document; absent while none is open. */
  document?: string;
  /** Active viewer mode id (for example `viewer` or `editor`); absent before the mode system runs. */
  mode?: string;
  /** This tab follows another participant's shared view. */
  follower: boolean;
  seat: TabSeatState;
}

/** Longest string a report field may carry; CONNECT caps the same length again. */
export const TAB_REPORT_MAX_LENGTH = 120;

function clip(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text ? text.slice(0, TAB_REPORT_MAX_LENGTH) : undefined;
}

/** The write seat as this tab sees it. */
export function tabSeatState(): TabSeatState {
  const seat = getConnectWriteSeat();
  if (!seat.supported) return 'n/a';
  if (seat.mine) return 'mine';
  return seat.holder ? 'elsewhere' : 'none';
}

/** Display name of the open document: the saved scene's name, else its row id. */
function documentName(): string | undefined {
  const store = getSceneStore();
  if (!store) return undefined;
  const saved = store.getSnapshot().saved;
  return clip(saved?.name) ?? clip(store.openDocumentId);
}

/** Snapshot of this tab. `projectName` comes from the project store, which the plugin loads on demand. */
export function readTabReport(viewer: RVViewer | null | undefined, projectName?: string | null): TabReport {
  const multiuser = viewer?.getPlugin?.<RVViewerPlugin & { isFollowingSharedView?: boolean }>('multiuser');
  const report: TabReport = { follower: multiuser?.isFollowingSharedView === true, seat: tabSeatState() };
  const project = clip(projectName);
  const document = documentName();
  const mode = clip(viewer?.modes?.activeMode);
  if (project) report.project = project;
  if (document) report.document = document;
  if (mode) report.mode = mode;
  return report;
}

export function sameTabReport(a: TabReport | null, b: TabReport): boolean {
  return !!a && a.project === b.project && a.document === b.document && a.mode === b.mode
    && a.follower === b.follower && a.seat === b.seat;
}

/** Minimum gap between two `viewer_status` frames caused by a report change (a document switch fires many events). */
export const TAB_REPORT_THROTTLE_MS = 400;
