// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { subscribeWebOperatorPanelChanges, WEB_OPERATOR_PANEL_PROBLEM, WEB_OPERATOR_PANEL_TYPE } from './rv-web-operator-panel';
import { registerPanelHostReadiness } from '../hmi/panel-registry';
import { clearProblemsOfCode } from '../hmi/problems-store';
import type { RVWebOperatorPanel, WebOperatorPanelEntry, WebOperatorPanelHostTarget } from './rv-web-operator-panel';
import type { WebOperatorPanelHost } from './rv-web-operator-panel-host';

/** Eager presence check only. Controllers, validation and Problems load with the first panel. */
export class WebOperatorPanelLoader {
  private _host: WebOperatorPanelHost | null = null;
  private _loading: Promise<void> | null = null;
  private _scheduled = false;
  private _active = false;
  private _disposed = false;
  private readonly _empty: readonly WebOperatorPanelEntry[] = [];
  private readonly _listeners = new Set<() => void>();
  private readonly _offChannel: () => void;
  private readonly _offReadiness: () => void;

  constructor(private readonly target: WebOperatorPanelHostTarget,
    private readonly loadHost = () => import('./rv-web-operator-panel-host')) {
    this._offReadiness = registerPanelHostReadiness('operator-panel', () => this.ready());
    this._offChannel = subscribeWebOperatorPanelChanges(() => this.requestRescan());
  }

  get entries(): readonly WebOperatorPanelEntry[] { return this._host?.entries ?? this._empty; }
  getEntries = (): readonly WebOperatorPanelEntry[] => this.entries;
  subscribe = (cb: () => void): (() => void) => {
    this._listeners.add(cb);
    return () => { this._listeners.delete(cb); };
  };

  ready(): Promise<void> { this.rescan(); return this.whenReady(); }

  /** Call after model load when a consumer needs the first panel's validation verdict. */
  whenReady(): Promise<void> {
    if (this._scheduled) this.rescan();
    return this._loading ?? Promise.resolve();
  }

  reset(): void {
    if (this._disposed) return;
    this._active = true;
    if (this._host) this._host.reset();
    else this.rescan();
  }

  rescan(): void {
    this._scheduled = false;
    if (this._disposed) return;
    this._active = true;
    if (this._host) { this._host.rescan(); return; }
    if (this._loading || !this._hasPanels()) return;
    this._loading = this.loadHost().then(({ WebOperatorPanelHost }) => {
      // Clear, dispose, edits and model switches may happen while the chunk loads.
      // Always use the current registry, never a captured component or config.
      if (this._disposed || !this._active || !this._hasPanels()) return;
      this._host = new WebOperatorPanelHost(this.target);
      this._offChannel(); // The activated host owns component-change subscriptions now.
      this._host.subscribe(() => { for (const cb of this._listeners) cb(); });
      this._host.rescan();
    }).catch((error) => {
      console.warn('[WebOperatorPanel] runtime failed to load:', error);
    }).finally(() => { this._loading = null; });
  }

  requestRescan(): void {
    if (this._disposed || this._scheduled) return;
    this._scheduled = true;
    queueMicrotask(() => { if (this._scheduled) this.rescan(); });
  }

  clear(): void {
    this._active = false;
    this._scheduled = false;
    this._host?.clear();
    // `clear-model` code: dropped on every model clear, also when the host never loaded.
    clearProblemsOfCode(WEB_OPERATOR_PANEL_PROBLEM);
  }

  dispose(): void {
    this.clear();
    this._disposed = true;
    this._offReadiness();
    this._offChannel();
    this._host?.dispose();
    this._host = null;
    this._listeners.clear();
  }

  private _hasPanels(): boolean {
    return this.target.registry?.getAll<RVWebOperatorPanel>(WEB_OPERATOR_PANEL_TYPE)
      .some(({ instance }) => !instance.disposed) ?? false;
  }
}
