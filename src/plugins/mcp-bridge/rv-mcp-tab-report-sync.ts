// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { subscribeConnectWriteSeat } from '../../core/hmi/connect-write-seat';
import { getSceneStore } from '../../core/hmi/scene/scene-store-ref';
import type { RVViewer } from '../../core/rv-viewer';
import {
  readTabReport, sameTabReport, TAB_REPORT_THROTTLE_MS, type TabReport,
} from './rv-mcp-tab-report';

/** browser → server: this tab's visibility and claim proof (plan-564). */
export interface ViewerStatusFrame {
  type: 'viewer_status';
  visible: boolean;
  seq: number;
  claimToken?: string;
  claimSession?: { id: string; secret: string };
  /** plan-668: AI control is on in this tab. CONNECT makes a tab an owner
   *  candidate with its first `viewer_status` and publishes its catalog only
   *  while this is true. Absent = an older browser (treated as AI on). */
  ai?: boolean;
  /** plan-2220 E8: "AI may control SolidCraft" is on in this tab. CONNECT adds the
   *  SolidCraft server of the CONNECTED Live Link instance to the AI panel's CLI
   *  only while this is true for the owner tab. Absent = off. */
  aiSolidCraft?: boolean;
  /** plan-2400: the hello capabilities again (`multiTab`, `cadLive`, …). CONNECT re-reads them from every status. */
  capabilities?: Record<string, number>;
  /** plan-2400: what this tab shows (display names and ids only). CONNECT lists it in `web_tab_list`; display only. */
  project?: string;
  document?: string;
  mode?: string;
  follower?: boolean;
  seat?: TabReport['seat'];
  /** plan-2400: reconnect proof of THIS page, only in the very first frame of a new connection. */
  tabResume?: { id: string; secret: string };
}

/**
 * Build the `viewer_status` frame (plan-564). A pending launcher token wins
 * over a stored session — it is what starts a NEW claim; afterwards only the
 * session travels. Never a self-reported "claimed" flag: CONNECT decides.
 */
export function buildViewerStatusFrame(
  visible: boolean,
  seq: number,
  claimToken: string | null,
  session: { id: string; secret: string } | null,
  ai?: boolean,
  aiSolidCraft?: boolean,
  extras?: { capabilities?: Record<string, number>; report?: TabReport | null; resume?: { id: string; secret: string } | null },
): ViewerStatusFrame {
  const frame: ViewerStatusFrame = { type: 'viewer_status', visible, seq };
  if (claimToken) frame.claimToken = claimToken;
  else if (session) frame.claimSession = session;
  if (ai !== undefined) frame.ai = ai;
  if (aiSolidCraft !== undefined) frame.aiSolidCraft = aiSolidCraft;
  if (extras?.capabilities) frame.capabilities = extras.capabilities;
  const report = extras?.report;
  if (report) {
    if (report.project) frame.project = report.project;
    if (report.document) frame.document = report.document;
    if (report.mode) frame.mode = report.mode;
    frame.follower = report.follower;
    frame.seat = report.seat;
  }
  if (extras?.resume) frame.tabResume = extras.resume;
  return frame;
}

interface TabReportSyncOptions {
  getViewer: () => RVViewer | null;
  isSocketOpen: () => boolean;
  sendStatus: () => void;
  emitChanged: () => void;
}

export class RVMcpTabReportSync {
  /** plan-2400: the last report sent and when, so a change is sent again but throttled. */
  private _sentReport: TabReport | null = null;
  private _reportSentAt = 0;
  private _reportTimer: ReturnType<typeof setTimeout> | null = null;
  private _reportSources: Array<() => void> = [];
  private _reportSourcesAttached = false;
  private _sceneSourceAttached = false;
  private _projectName: string | null = null;

  constructor(private readonly _options: TabReportSyncOptions) {}

  getSnapshot(): TabReport {
    return this._sentReport ?? this.currentReport();
  }

  currentReport(): TabReport {
    return readTabReport(this._options.getViewer(), this._projectName);
  }

  sendReport(report: TabReport, sendFrame: () => void): void {
    const reportChanged = !sameTabReport(this._sentReport, report);
    this._sentReport = report;
    this._reportSentAt = Date.now();
    sendFrame();
    this._attachReportSources();
    if (reportChanged) this._options.emitChanged(); // the "This tab" row in Settings > AI reads the report
  }

  detachReportSources(): void {
    for (const off of this._reportSources.splice(0)) { try { off(); } catch { /* already gone */ } }
    this._reportSourcesAttached = false;
    this._sceneSourceAttached = false;
    if (this._reportTimer !== null) { clearTimeout(this._reportTimer); this._reportTimer = null; }
  }

  /**
   * plan-2400: a change of project, document, mode, follower or write seat goes out again as a `viewer_status`, at most one
   * frame per {@link TAB_REPORT_THROTTLE_MS} (a document switch fires many events). Display data only: nothing here
   * decides who may write.
   */
  private _onReportSourceChanged(): void {
    if (this._reportTimer !== null || !this._options.isSocketOpen()) return;
    const wait = Math.max(0, this._reportSentAt + TAB_REPORT_THROTTLE_MS - Date.now());
    this._reportTimer = setTimeout(() => {
      this._reportTimer = null;
      if (!this._options.isSocketOpen()) return;
      if (!sameTabReport(this._sentReport, this.currentReport())) this._options.sendStatus();
    }, wait);
  }

  private _attachReportSources(): void {
    const changed = () => this._onReportSourceChanged();
    // The scene store is created after the plugins; pick it up on a later frame when it was not there yet.
    if (!this._sceneSourceAttached) {
      const store = getSceneStore();
      if (store) { this._sceneSourceAttached = true; this._reportSources.push(store.subscribe(changed)); }
    }
    if (this._reportSourcesAttached) return;
    this._reportSourcesAttached = true;
    this._reportSources.push(subscribeConnectWriteSeat(changed));
    for (const event of ['mode-changed', 'model-loaded', 'model-cleared'] as const) {
      const off = this._options.getViewer()?.on?.(event, changed);
      if (typeof off === 'function') this._reportSources.push(off);
    }
    // The project store is a heavy module; it loads on demand and then reports its name.
    void import('../../core/project/project-store').then(({ getProjectStore }) => {
      if (!this._reportSourcesAttached) return;
      const projects = getProjectStore();
      const read = () => { this._projectName = projects.getProject()?.name ?? null; changed(); };
      this._projectName = projects.getProject()?.name ?? null;
      this._reportSources.push(projects.subscribe(read));
      changed();
    }).catch(() => { /* no project store (embed): the report simply has no project */ });
  }
}
